import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  ActivityLog,
  Client,
  DocumentModel,
  DocumentRequest,
  JobEmployeeAssignment,
  JobMaster,
  Notification,
  Organization,
  User,
  WorkMaster,
} from '../models/prismaModels.js';
import { sendClientEmail } from '../utils/emailService.js';

const ADMIN_ROLES = new Set(['Super Admin', 'CA Admin', 'Manager']);
const isAdminRole = (role?: string) => Boolean(role && ADMIN_ROLES.has(role));

const createDocumentRequestSchema = z.object({
  jobId: z.string().min(1, 'Job is required'),
  documentName: z.string().trim().min(2, 'Document name must be at least 2 characters').max(191),
  reason: z.string().trim().max(2000).optional().nullable(),
  canProceedWithoutDoc: z.boolean(),
  wantsClientEmail: z.boolean().optional().default(false),
  recipientEmail: z.string().trim().max(191).optional().nullable(),
  emailSubject: z.string().trim().max(255).optional().nullable(),
  emailBody: z.string().trim().max(5000).optional().nullable(),
});

const adminSendSchema = z.object({
  recipientEmail: z.string().trim().email('Please enter a valid client email address'),
  emailSubject: z.string().trim().min(3, 'Email subject is required').max(255),
  emailBody: z.string().trim().min(5, 'Email body is required').max(5000),
  adminRemarks: z.string().trim().max(1000).optional().nullable(),
});

const adminRejectSchema = z.object({
  adminRemarks: z.string().trim().max(1000).optional().nullable(),
  unblockWork: z.boolean().optional().default(false),
});

const notifyAdmins = async (
  organizationId: string,
  title: string,
  message: string,
  relatedEntity: { entityType: string; entityId: string },
  excludeUserId?: string
) => {
  try {
    const admins = await User.find({
      organizationId,
      role: { $in: ['Super Admin', 'CA Admin', 'Manager'] },
      status: 'active',
    }).select('_id');

    const targets = admins.filter((a: any) => String(a._id) !== String(excludeUserId || ''));
    if (targets.length === 0) return;

    await Notification.insertMany(
      targets.map((a: any) => ({
        organizationId,
        userId: a._id,
        type: 'warning',
        title,
        message,
        relatedEntity,
      }))
    );
  } catch {
    // non-fatal
  }
};

const notifyUser = async (
  organizationId: string,
  userId: string | null | undefined,
  type: 'info' | 'warning' | 'success' | 'alert',
  title: string,
  message: string,
  relatedEntity: { entityType: string; entityId: string }
) => {
  if (!userId) return;
  try {
    await Notification.create({
      organizationId,
      userId,
      type,
      title,
      message,
      relatedEntity,
    });
  } catch {
    // non-fatal
  }
};

const buildDefaultEmailDraft = ({
  clientName,
  documentName,
  workNames,
  jobCode,
  reason,
  firmName,
}: {
  clientName: string;
  documentName: string;
  workNames: string[];
  jobCode: string;
  reason?: string | null;
  firmName: string;
}) => {
  const workContext = workNames.length > 0 ? workNames.join(', ') : `Job ${jobCode}`;
  const subject = `Document Required: ${documentName} - ${clientName} (${jobCode})`;
  const lines = [
    `Dear ${clientName},`,
    '',
    `We are currently working on your ${workContext} (Ref: ${jobCode}). To proceed without delay, we require the following document which is currently unavailable in our records:`,
    '',
    `• Required Document: ${documentName}`,
  ];
  if (reason && reason.trim()) {
    lines.push(`• Note: ${reason.trim()}`);
  }
  lines.push(
    '',
    'Kindly share a clear copy of the above document at your earliest convenience so we can complete your filing/work on schedule.',
    '',
    'Best regards,',
    firmName
  );
  return {
    subject,
    body: lines.join('\n'),
  };
};

export const createDocumentRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = createDocumentRequestSchema.parse(req.body);

    const job = await JobMaster.findOne({ _id: validated.jobId, organizationId });
    if (!job) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const callerIsAdmin = isAdminRole(req.user!.role);
    const callerEmpId = req.user!.employeeId ? String(req.user!.employeeId) : null;

    if (!callerIsAdmin) {
      if (!callerEmpId) {
        res.status(403).json({
          success: false,
          message: 'Your account is not linked to an employee profile.',
        });
        return;
      }
      const myAssign = await JobEmployeeAssignment.findOne({
        organizationId,
        jobId: job._id,
        employeeId: callerEmpId,
        isActive: true,
      });
      if (!myAssign) {
        res.status(403).json({
          success: false,
          message: 'You are not actively assigned to this job.',
        });
        return;
      }
    }

    const client = job.clientId
      ? await Client.findOne({ _id: job.clientId, organizationId })
      : null;

    const org = await Organization.findById(organizationId);
    const firmName = org?.name || 'CA ProFlow';

    const workIds: string[] = Array.isArray(job.workMasterIds) && job.workMasterIds.length > 0
      ? job.workMasterIds.map(String)
      : job.workMasterId
      ? [String(job.workMasterId)]
      : [];
    const works = workIds.length > 0
      ? await WorkMaster.find({ _id: { $in: workIds }, organizationId }).select('workName')
      : [];
    const workNames = works.map((w: any) => w.workName).filter(Boolean);

    const clientLabel = job.companyName || client?.businessName || client?.name || 'Client';
    const blocksWork = !validated.canProceedWithoutDoc;
    const wantsClientEmail = Boolean(validated.wantsClientEmail);

    // Ensure a Not Available document record exists in Client Vault if clientId is present
    let linkedDocId: string | null = null;
    if (job.clientId) {
      const existingDocs = await DocumentModel.find({
        organizationId,
        clientId: job.clientId,
      });
      const targetLower = validated.documentName.trim().toLowerCase();
      const existingMatch = existingDocs.find(
        (d: any) => (d.documentName || '').trim().toLowerCase() === targetLower
      );
      if (existingMatch) {
        linkedDocId = String(existingMatch._id);
        if (existingMatch.availabilityStatus !== 'Not Available') {
          await DocumentModel.findOneAndUpdate(
            { _id: existingMatch._id, organizationId },
            {
              availabilityStatus: 'Not Available',
              internalCheckStatus: wantsClientEmail ? 'Not Available Internally' : 'Pending',
              description: validated.reason || existingMatch.description || undefined,
            }
          );
        }
      } else {
        const createdDoc = await DocumentModel.create({
          organizationId,
          clientId: job.clientId,
          documentName: validated.documentName.trim(),
          availabilityStatus: 'Not Available',
          internalCheckStatus: wantsClientEmail ? 'Not Available Internally' : 'Pending',
          uploadedBy: req.user!.userId,
          description: validated.reason || `Reported missing on job ${job.jobCode}`,
        });
        linkedDocId = String(createdDoc._id);
      }
    }

    const defaultDraft = buildDefaultEmailDraft({
      clientName: clientLabel,
      documentName: validated.documentName.trim(),
      workNames,
      jobCode: job.jobCode,
      reason: validated.reason,
      firmName,
    });

    const emailStatus = wantsClientEmail ? 'Pending Admin Approval' : 'None';
    const recipientEmail = wantsClientEmail
      ? (validated.recipientEmail?.trim() || client?.email || null)
      : null;

    const docRequest = await DocumentRequest.create({
      organizationId,
      jobId: job._id,
      clientId: job.clientId || null,
      documentId: linkedDocId,
      documentName: validated.documentName.trim(),
      reason: validated.reason || null,
      canProceedWithoutDoc: validated.canProceedWithoutDoc,
      blocksWork,
      wantsClientEmail,
      emailStatus,
      recipientEmail,
      emailSubject: wantsClientEmail ? (validated.emailSubject?.trim() || defaultDraft.subject) : null,
      emailBody: wantsClientEmail ? (validated.emailBody?.trim() || defaultDraft.body) : null,
      requestedByUserId: req.user!.userId,
      requestedByEmployeeId: callerEmpId,
      requestedByName: req.user!.name,
      status: 'Open',
    });

    // If blocking work, pause the job so progress is clearly halted until resolved
    if (blocksWork && (job.status === 'Assigned' || job.status === 'In Progress')) {
      await JobMaster.findOneAndUpdate(
        { _id: job._id, organizationId },
        { status: 'Paused' }
      );
    }

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: blocksWork
        ? wantsClientEmail
          ? `Reported blocking missing doc "${validated.documentName.trim()}" on ${job.jobCode} (${clientLabel}) & queued client email for Admin approval`
          : `Reported blocking missing doc "${validated.documentName.trim()}" on ${job.jobCode} (${clientLabel}) - work paused`
        : wantsClientEmail
        ? `Logged non-blocking missing doc "${validated.documentName.trim()}" on ${job.jobCode} (${clientLabel}) & queued client email for Admin approval`
        : `Logged non-blocking missing doc "${validated.documentName.trim()}" on ${job.jobCode} (${clientLabel})`,
      entityType: 'DocumentRequest',
      entityId: String(docRequest._id),
      icon: wantsClientEmail ? 'mail' : 'alert-triangle',
      color: blocksWork ? 'red' : 'orange',
    });

    if (blocksWork || wantsClientEmail) {
      await notifyAdmins(
        organizationId,
        wantsClientEmail
          ? `Client Email Approval Needed: ${validated.documentName.trim()}`
          : `Job Blocked on Missing Doc: ${job.jobCode}`,
        wantsClientEmail
          ? `${req.user!.name} reported "${validated.documentName.trim()}" missing on ${job.jobCode} (${clientLabel})${
              blocksWork ? ' (blocking work)' : ' (work continuing)'
            }. Review and edit the email draft to send to the client.`
          : `${req.user!.name} marked "${validated.documentName.trim()}" as blocking on ${job.jobCode} (${clientLabel}). Work cannot proceed until resolved.`,
        { entityType: 'document_request', entityId: String(docRequest._id) },
        req.user!.userId
      );
    }

    const populated = await DocumentRequest.findOne({ _id: docRequest._id, organizationId })
      .populate('jobId', 'jobCode jobTitle companyName status priority dueDate')
      .populate('clientId', 'name businessName email mobile clientCode')
      .populate('requestedByEmployeeId', 'name employeeCode designation department');

    res.status(201).json({
      success: true,
      message: blocksWork
        ? wantsClientEmail
          ? 'Missing document logged. Work is paused and your client email request has been sent to Admin for review & approval.'
          : 'Missing document logged. Work on this job is paused until the document is received.'
        : wantsClientEmail
        ? 'Missing document logged (work can continue) and your client email request has been sent to Admin for review & approval.'
        : 'Missing document logged. Work can continue normally.',
      data: populated || docRequest,
    });
  } catch (error) {
    next(error);
  }
};

export const getDocumentRequests = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { jobId, clientId, emailStatus, status, blocksWork, search } = req.query;

    const filter: Record<string, any> = { organizationId };
    if (jobId && jobId !== 'All') filter.jobId = String(jobId);
    if (clientId && clientId !== 'All') filter.clientId = String(clientId);
    if (emailStatus && emailStatus !== 'All') filter.emailStatus = String(emailStatus);
    if (status && status !== 'All') filter.status = String(status);
    if (blocksWork === 'true') filter.blocksWork = true;
    if (blocksWork === 'false') filter.blocksWork = false;

    const callerIsAdmin = isAdminRole(req.user!.role);
    if (!callerIsAdmin) {
      const callerEmpId = req.user!.employeeId ? String(req.user!.employeeId) : null;
      if (callerEmpId) {
        const myAssigns = await JobEmployeeAssignment.find({
          organizationId,
          employeeId: callerEmpId,
          isActive: true,
        }).select('jobId');
        const myJobIds = myAssigns.map((a: any) => String(a.jobId));
        filter.$or = [
          { requestedByUserId: req.user!.userId },
          ...(myJobIds.length > 0 ? [{ jobId: { $in: myJobIds } }] : []),
        ];
      } else {
        filter.requestedByUserId = req.user!.userId;
      }
    }

    const [rows, allOrgRows] = await Promise.all([
      DocumentRequest.find(filter)
        .populate('jobId', 'jobCode jobTitle companyName status priority dueDate workMasterIds')
        .populate('clientId', 'name businessName email mobile clientCode')
        .populate('requestedByEmployeeId', 'name employeeCode designation department')
        .sort({ createdAt: -1 }),
      callerIsAdmin
        ? DocumentRequest.find({ organizationId })
        : DocumentRequest.find(filter),
    ]);

    const q = typeof search === 'string' ? search.trim().toLowerCase() : '';
    const filteredRows = q
      ? rows.filter((r: any) => {
          const docName = (r.documentName || '').toLowerCase();
          const jobCode = (r.jobId?.jobCode || '').toLowerCase();
          const clientName = (
            r.clientId?.businessName ||
            r.clientId?.name ||
            r.jobId?.companyName ||
            ''
          ).toLowerCase();
          const empName = (r.requestedByName || '').toLowerCase();
          return (
            docName.includes(q) ||
            jobCode.includes(q) ||
            clientName.includes(q) ||
            empName.includes(q)
          );
        })
      : rows;

    const summary = {
      total: allOrgRows.length,
      pendingAdminApproval: allOrgRows.filter(
        (r: any) => r.status === 'Open' && r.emailStatus === 'Pending Admin Approval'
      ).length,
      approvedAndSent: allOrgRows.filter((r: any) => r.emailStatus === 'Approved & Sent').length,
      blockingOpen: allOrgRows.filter((r: any) => r.status === 'Open' && r.blocksWork).length,
      openTotal: allOrgRows.filter((r: any) => r.status === 'Open').length,
      resolved: allOrgRows.filter((r: any) => r.status === 'Resolved').length,
    };

    res.json({
      success: true,
      data: {
        requests: filteredRows,
        summary,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const approveAndSendDocumentRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = adminSendSchema.parse(req.body);

    const existing = await DocumentRequest.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Document request not found' });
      return;
    }

    const org = await Organization.findById(organizationId);
    const dispatch = await sendClientEmail({
      to: validated.recipientEmail,
      subject: validated.emailSubject,
      body: validated.emailBody,
      fromName: org?.name || 'CA ProFlow',
    });

    if (!dispatch.delivered) {
      res.status(502).json({
        success: false,
        message: dispatch.error || 'Failed to send email to client',
      });
      return;
    }

    const now = dispatch.sentAt;
    const updated = await DocumentRequest.findOneAndUpdate(
      { _id: id, organizationId },
      {
        recipientEmail: validated.recipientEmail,
        emailSubject: validated.emailSubject,
        emailBody: validated.emailBody,
        adminRemarks: validated.adminRemarks?.trim() || existing.adminRemarks || null,
        emailStatus: 'Approved & Sent',
        reviewedByUserId: req.user!.userId,
        reviewedByName: req.user!.name,
        reviewedAt: now,
        sentAt: now,
      }
    )
      .populate('jobId', 'jobCode jobTitle companyName status priority dueDate')
      .populate('clientId', 'name businessName email mobile clientCode')
      .populate('requestedByEmployeeId', 'name employeeCode designation department');

    if (existing.documentId) {
      await DocumentModel.findOneAndUpdate(
        { _id: existing.documentId, organizationId },
        {
          internalCheckStatus: 'Not Available Internally',
          emailRequestedAt: now,
        }
      );
    }

    const jobCode = updated?.jobId?.jobCode || 'Job';
    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Approved & sent client document email for "${existing.documentName}" (${jobCode}) to ${validated.recipientEmail}`,
      entityType: 'DocumentRequest',
      entityId: String(existing._id),
      icon: 'mail',
      color: 'green',
    });

    await notifyUser(
      organizationId,
      existing.requestedByUserId,
      'success',
      `Client Email Sent: ${existing.documentName}`,
      `${req.user!.name} reviewed and sent your document request for "${existing.documentName}" (${jobCode}) to ${validated.recipientEmail}.`,
      { entityType: 'document_request', entityId: String(existing._id) }
    );

    res.json({
      success: true,
      message: `Email approved and sent to ${validated.recipientEmail}.`,
      data: {
        request: updated,
        dispatch: {
          mode: dispatch.mode,
          messageId: dispatch.messageId,
          sentAt: dispatch.sentAt,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const rejectDocumentRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = adminRejectSchema.parse(req.body);

    const existing = await DocumentRequest.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Document request not found' });
      return;
    }

    const now = new Date();
    const updatePayload: Record<string, any> = {
      emailStatus: 'Rejected',
      reviewedByUserId: req.user!.userId,
      reviewedByName: req.user!.name,
      reviewedAt: now,
      adminRemarks: validated.adminRemarks?.trim() || null,
    };

    if (validated.unblockWork) {
      updatePayload.blocksWork = false;
      updatePayload.canProceedWithoutDoc = true;
      updatePayload.status = 'Resolved';
      updatePayload.resolvedAt = now;
      updatePayload.resolvedByUserId = req.user!.userId;
    }

    const updated = await DocumentRequest.findOneAndUpdate(
      { _id: id, organizationId },
      updatePayload
    )
      .populate('jobId', 'jobCode jobTitle companyName status priority dueDate')
      .populate('clientId', 'name businessName email mobile clientCode')
      .populate('requestedByEmployeeId', 'name employeeCode designation department');

    if (validated.unblockWork) {
      await maybeUnpauseJob(organizationId, String(existing.jobId));
    }

    await notifyUser(
      organizationId,
      existing.requestedByUserId,
      'warning',
      `Document Email Declined: ${existing.documentName}`,
      `${req.user!.name} declined sending the client email for "${existing.documentName}"${
        validated.adminRemarks ? `: ${validated.adminRemarks}` : '.'
      }${validated.unblockWork ? ' Job has been unblocked so you can continue.' : ''}`,
      { entityType: 'document_request', entityId: String(existing._id) }
    );

    res.json({
      success: true,
      message: validated.unblockWork
        ? 'Email request declined and job unblocked.'
        : 'Email request declined.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

const maybeUnpauseJob = async (organizationId: string, jobId: string) => {
  const remainingBlockers = await DocumentRequest.countDocuments({
    organizationId,
    jobId,
    blocksWork: true,
    status: 'Open',
  });
  if (remainingBlockers === 0) {
    const job = await JobMaster.findOne({ _id: jobId, organizationId });
    if (job && job.status === 'Paused') {
      await JobMaster.findOneAndUpdate(
        { _id: jobId, organizationId },
        { status: 'In Progress' }
      );
    }
  }
};

export const resolveDocumentRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const adminRemarks =
      typeof req.body?.adminRemarks === 'string' ? req.body.adminRemarks.trim() : undefined;

    const existing = await DocumentRequest.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Document request not found' });
      return;
    }

    const now = new Date();
    const updated = await DocumentRequest.findOneAndUpdate(
      { _id: id, organizationId },
      {
        status: 'Resolved',
        resolvedAt: now,
        resolvedByUserId: req.user!.userId,
        ...(adminRemarks ? { adminRemarks } : {}),
      }
    )
      .populate('jobId', 'jobCode jobTitle companyName status priority dueDate')
      .populate('clientId', 'name businessName email mobile clientCode')
      .populate('requestedByEmployeeId', 'name employeeCode designation department');

    await maybeUnpauseJob(organizationId, String(existing.jobId));

    const jobCode = updated?.jobId?.jobCode || 'Job';
    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Resolved missing document "${existing.documentName}" on ${jobCode} - work unblocked`,
      entityType: 'DocumentRequest',
      entityId: String(existing._id),
      icon: 'check',
      color: 'green',
    });

    if (String(existing.requestedByUserId) !== String(req.user!.userId)) {
      await notifyUser(
        organizationId,
        existing.requestedByUserId,
        'success',
        `Document Received · Job Unblocked (${jobCode})`,
        `"${existing.documentName}" has been marked received by ${req.user!.name}. You can resume work on ${jobCode}.`,
        { entityType: 'job', entityId: String(existing.jobId) }
      );
    }

    res.json({
      success: true,
      message: `Marked "${existing.documentName}" as resolved. Job is ready to continue.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

