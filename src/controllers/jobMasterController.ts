import { Request, Response, NextFunction } from 'express';
import {
  JobMaster,
  JobSwitchLog,
  JobEmployeeAssignment,
  JobDailyLog,
  DocumentRequest,
  WorkAssignment,
  Client,
  WorkMaster,
  Employee,
  User,
  ClientWorkMapping,
} from '../models/prismaModels.js';
import { ActivityLog, Notification } from '../models/Operations.js';
import { isAdminRole } from '../middlewares/auth.js';
import {
  jobMasterCreateSchema,
  jobSubmitCompletionSchema,
  jobReviewAcceptSchema,
  jobWorkPushSchema,
  jobSwitchEmployeeSchema,
  jobRevokeEmployeeSchema,
  jobAssignDocOnlySchema,
  jobAssignEmployeeSchema,
  jobFromMappingSchema,
  jobRespondSchema,
  jobDailyLogSchema,
} from '../validators/index.js';

const getTodayDateKey = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const notifyAdmins = async (
  organizationId: string,
  title: string,
  message: string,
  relatedEntity?: { entityType: string; entityId: string },
  excludeUserId?: string
) => {
  const admins = await User.find({
    organizationId,
    role: { $in: ['Super Admin', 'CA Admin', 'Manager'] },
    status: 'active',
  }).select('_id');

  for (const admin of admins) {
    if (excludeUserId && String(admin._id) === String(excludeUserId)) continue;
    await Notification.create({
      organizationId,
      userId: String(admin._id),
      type: 'info',
      title,
      message,
      relatedEntity,
    });
  }
};

const upsertJobAssignment = async (
  organizationId: string,
  jobId: string,
  employeeId: string,
  opts: {
    assignedBy?: string;
    assignmentType?: 'Primary' | 'Co-Assigned' | 'Transferred' | 'Partial' | 'Doc Only';
    resetAcceptance?: boolean;
    assignedWorkIds?: string[] | null;
  } = {}
) => {
  const existing = await JobEmployeeAssignment.findOne({
    organizationId,
    jobId,
    employeeId,
  });

  const normalizedWorkIds =
    opts.assignedWorkIds !== undefined
      ? Array.isArray(opts.assignedWorkIds) && opts.assignedWorkIds.length > 0
        ? Array.from(new Set(opts.assignedWorkIds.map(String).filter(Boolean)))
        : null
      : undefined;

  const isDocOnly = opts.assignmentType === 'Doc Only';

  if (existing) {
    const updatePayload: Record<string, any> = {
      isActive: true,
      removedAt: null,
      removedReason: null,
      assignedBy: opts.assignedBy || existing.assignedBy,
      assignedAt: new Date(),
      ...(opts.assignmentType ? { assignmentType: opts.assignmentType } : {}),
      ...(normalizedWorkIds !== undefined ? { assignedWorkIds: normalizedWorkIds } : {}),
    };
    if (isDocOnly) {
      updatePayload.acceptanceStatus = 'Accepted';
      updatePayload.acceptedAt = new Date();
      updatePayload.rejectedAt = null;
      updatePayload.rejectionReason = null;
      updatePayload.workStatus = 'Not Started';
    } else if (opts.resetAcceptance || !existing.isActive) {
      updatePayload.acceptanceStatus = 'Pending';
      updatePayload.acceptedAt = null;
      updatePayload.rejectedAt = null;
      updatePayload.rejectionReason = null;
      updatePayload.workStatus = 'Not Started';
    }
    return JobEmployeeAssignment.findOneAndUpdate(
      { _id: existing._id, organizationId },
      updatePayload,
      { new: true }
    );
  }

  return JobEmployeeAssignment.create({
    organizationId,
    jobId,
    employeeId,
    assignmentType: opts.assignmentType || 'Primary',
    assignedWorkIds: normalizedWorkIds ?? null,
    acceptanceStatus: isDocOnly ? 'Accepted' : 'Pending',
    acceptedAt: isDocOnly ? new Date() : null,
    workStatus: 'Not Started',
    assignedBy: opts.assignedBy || null,
    assignedAt: new Date(),
    isActive: true,
  });
};

const attachSwitchHistory = async (organizationId: string, jobs: any[]) => {
  if (jobs.length === 0) return [];
  const jobIds = jobs.map((j) => j._id);
  const allWorkIds = Array.from(
    new Set(
      jobs.flatMap((j) => {
        const ids: string[] = [];
        if (Array.isArray(j.workMasterIds)) ids.push(...j.workMasterIds.map(String));
        if (j.workMasterId) {
          const single = typeof j.workMasterId === 'object' ? j.workMasterId._id || j.workMasterId.id : j.workMasterId;
          if (single) ids.push(String(single));
        }
        return ids;
      })
    )
  );
  const allEmployeeIds = Array.from(
    new Set(
      jobs.flatMap((j) => {
        const ids: string[] = [];
        if (Array.isArray(j.employeeIds)) ids.push(...j.employeeIds.map(String));
        if (Array.isArray(j.selectedEmployeeIds)) ids.push(...j.selectedEmployeeIds.map(String));
        if (j.employeeId) {
          const single = typeof j.employeeId === 'object' ? j.employeeId._id || j.employeeId.id : j.employeeId;
          if (single) ids.push(String(single));
        }
        return ids;
      })
    )
  );

  const [logs, extraWorks, extraEmployees, assignments, dailyLogs, docRequests] = await Promise.all([
    JobSwitchLog.find({
      organizationId,
      jobId: { $in: jobIds },
    })
      .populate('fromEmployeeId', 'name employeeCode designation')
      .populate('toEmployeeId', 'name employeeCode designation')
      .populate('switchedBy', 'name email role')
      .sort({ switchedAt: -1 }),
    allWorkIds.length > 0
      ? WorkMaster.find({ organizationId, _id: { $in: allWorkIds } }).populate(
          'taxId',
          'taxName taxGroup frequency filingFrequency applicableFinancialYear dueDateRule originalDueDate extendedDueDate effectiveDueDate submissionDate filingSchedule'
        )
      : Promise.resolve([]),
    allEmployeeIds.length > 0
      ? Employee.find({ organizationId, _id: { $in: allEmployeeIds } }).select(
          'name employeeCode designation email mobile department'
        )
      : Promise.resolve([]),
    JobEmployeeAssignment.find({
      organizationId,
      jobId: { $in: jobIds },
    })
      .populate('employeeId', 'name employeeCode designation email mobile department')
      .populate('assignedBy', 'name email role')
      .sort({ assignedAt: -1 }),
    JobDailyLog.find({
      organizationId,
      jobId: { $in: jobIds },
    })
      .populate('employeeId', 'name employeeCode designation')
      .sort({ logDate: -1, updatedAt: -1 }),
    DocumentRequest.find({
      organizationId,
      jobId: { $in: jobIds },
    }).sort({ createdAt: -1 }),
  ]);

  const docRequestMap = new Map<string, any[]>();
  for (const dr of docRequests) {
    const list = docRequestMap.get(dr.jobId) || [];
    list.push(dr);
    docRequestMap.set(dr.jobId, list);
  }

  const logMap = new Map<string, any[]>();
  for (const log of logs) {
    const list = logMap.get(log.jobId) || [];
    list.push(log);
    logMap.set(log.jobId, list);
  }

  const assignmentMap = new Map<string, any[]>();
  for (const a of assignments) {
    const list = assignmentMap.get(a.jobId) || [];
    list.push(a);
    assignmentMap.set(a.jobId, list);
  }

  const dailyLogMap = new Map<string, any[]>();
  for (const dl of dailyLogs) {
    const list = dailyLogMap.get(dl.jobId) || [];
    list.push(dl);
    dailyLogMap.set(dl.jobId, list);
  }

  const todayKey = getTodayDateKey();
  const workMap = new Map<string, any>(extraWorks.map((w: any) => [String(w._id), w]));
  const empMap = new Map<string, any>(extraEmployees.map((e: any) => [String(e._id), e]));

  return jobs.map((job) => {
    const worksList =
      Array.isArray(job.workMasterIds) && job.workMasterIds.length > 0
        ? job.workMasterIds.map((id: any) => workMap.get(String(id))).filter(Boolean)
        : job.workMasterId
        ? [job.workMasterId]
        : [];
    const assignedIds: string[] =
      job.status === 'Unassigned'
        ? []
        : Array.isArray(job.employeeIds) && job.employeeIds.length > 0
        ? job.employeeIds.map(String)
        : job.employeeId
        ? [String(typeof job.employeeId === 'object' ? job.employeeId._id || job.employeeId.id : job.employeeId)]
        : [];
    const employeesList = assignedIds.map((id) => empMap.get(id)).filter(Boolean);

    const selectedPoolIds: string[] = Array.from(
      new Set([
        ...(Array.isArray(job.selectedEmployeeIds) ? job.selectedEmployeeIds.map(String) : []),
        ...(Array.isArray(job.employeeIds) ? job.employeeIds.map(String) : []),
        ...(job.employeeId
          ? [String(typeof job.employeeId === 'object' ? job.employeeId._id || job.employeeId.id : job.employeeId)]
          : []),
      ])
    );
    const selectedEmployeesList = selectedPoolIds.map((id) => empMap.get(id)).filter(Boolean);

    const jobDailyLogs = dailyLogMap.get(job._id) || [];
    const rawAssignments = assignmentMap.get(job._id) || [];
    const existingAssignEmpIds = new Set(
      rawAssignments.map((a: any) => String(a.employeeId?._id || a.employeeId))
    );

    // Backfill virtual assignment objects for legacy jobs created before JobEmployeeAssignment existed
    const mergedAssignments = [
      ...rawAssignments,
      ...assignedIds
        .filter((eid) => !existingAssignEmpIds.has(eid))
        .map((eid) => ({
          _id: `virtual-${job._id}-${eid}`,
          jobId: job._id,
          employeeId: empMap.get(eid) || { _id: eid, name: 'Employee' },
          assignmentType: 'Primary',
          acceptanceStatus: job.status === 'Completed' ? 'Accepted' : 'Pending',
          workStatus:
            job.status === 'Completed'
              ? 'Completed'
              : job.status === 'In Progress'
              ? 'In Progress'
              : job.status === 'Submitted for Review'
              ? 'Submitted'
              : 'Not Started',
          assignedAt: job.assignedAt,
          isActive: true,
        })),
    ].map((a: any) => {
      const eid = String(a.employeeId?._id || a.employeeId);
      const empLogs = jobDailyLogs.filter(
        (dl: any) => String(dl.employeeId?._id || dl.employeeId) === eid
      );
      const todayLog = empLogs.find((dl: any) => dl.logDate === todayKey) || null;
      const latestLog = empLogs[0] || null;
      const rawWorkIds: string[] = Array.isArray(a.assignedWorkIds)
        ? a.assignedWorkIds.map(String).filter(Boolean)
        : [];
      const assignedWorks =
        rawWorkIds.length > 0
          ? rawWorkIds.map((wid) => workMap.get(wid)).filter(Boolean)
          : worksList;
      return {
        ...a,
        assignedWorkIds: rawWorkIds.length > 0 ? rawWorkIds : worksList.map((w: any) => String(w._id || w.id)),
        assignedWorks,
        todayLog,
        latestLog,
      };
    });

    const jobDocRequests = docRequestMap.get(job._id) || [];
    const blockingDocRequests = jobDocRequests.filter(
      (dr: any) => dr.status === 'Open' && dr.blocksWork
    );

    return {
      ...job,
      works: worksList,
      employees: employeesList,
      selectedEmployees: selectedEmployeesList,
      employeeAssignments: mergedAssignments,
      dailyLogs: jobDailyLogs,
      documentRequests: jobDocRequests,
      blockingDocumentRequests: blockingDocRequests,
      switchHistory: logMap.get(job._id) || [],
    };
  });
};

export const getJobs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const {
      status,
      clientId,
      employeeId,
      isWorkPushed,
      search,
      page = '1',
      limit = '50',
    } = req.query;

    const query: any = { organizationId };

    if (status && status !== 'All') {
      query.status = status;
    }
    if (clientId && clientId !== 'All') {
      query.clientId = clientId;
    }
    const callerIsAdmin = isAdminRole(req.user!.role);
    const callerEmployeeId = req.user!.employeeId ? String(req.user!.employeeId) : null;

    if (!callerIsAdmin && !callerEmployeeId) {
      res.json({
        success: true,
        data: {
          jobs: [],
          pagination: {
            total: 0,
            page: parseInt(page as string, 10) || 1,
            limit: parseInt(limit as string, 10) || 50,
            pages: 1,
          },
        },
      });
      return;
    }

    const filterByEmployeeId = !callerIsAdmin
      ? callerEmployeeId
      : employeeId && employeeId !== 'All'
      ? String(employeeId)
      : null;

    if (!callerIsAdmin) {
      query.status = query.status || { $ne: 'Unassigned' };
    }
    if (isWorkPushed === 'true') {
      query.isWorkPushed = true;
    } else if (isWorkPushed === 'false') {
      query.isWorkPushed = false;
    }
    if (search) {
      query.$or = [
        { jobCode: { $regex: search, $options: 'i' } },
        { period: { $regex: search, $options: 'i' } },
        { remarks: { $regex: search, $options: 'i' } },
        { workPushReason: { $regex: search, $options: 'i' } },
      ];
    }

    const pageNum = parseInt(page as string, 10) || 1;
    const limitNum = parseInt(limit as string, 10) || 50;
    const skip = (pageNum - 1) * limitNum;

    const jobsQuery = JobMaster.find(query)
      .populate('clientId', 'name businessName clientCode pan mobile email alternateMobile secondaryEmail designation tagId')
      .populate('workMasterId', 'workName category timeline defaultPriority defaultDocuments defaultDocumentFiles taxId')
      .populate('clientWorkMappingId', 'mappingCode workGivenDate requestedDocuments documentRequestSentAt notes')
      .populate('employeeId', 'name employeeCode designation email mobile department')
      .populate('assignedBy', 'name email')
      .populate('submittedBy', 'name email')
      .populate('reviewedBy', 'name email')
      .populate('workPushedBy', 'name email')
      .sort({ assignedAt: -1 });

    let total: number;
    let jobs: any[];
    if (filterByEmployeeId) {
      const allMatching = await jobsQuery;
      const filtered = allMatching.filter((j: any) => {
        if (!callerIsAdmin && j.status === 'Unassigned') return false;
        const primaryId = j.employeeId?._id || j.employeeId;
        if (primaryId && String(primaryId) === filterByEmployeeId) return true;
        return Array.isArray(j.employeeIds) && j.employeeIds.map(String).includes(filterByEmployeeId);
      });
      total = filtered.length;
      jobs = filtered.slice(skip, skip + limitNum);
    } else {
      total = await JobMaster.countDocuments(query);
      jobs = await jobsQuery.skip(skip).limit(limitNum);
    }

    const enrichedJobs = await attachSwitchHistory(organizationId, jobs);

    res.json({
      success: true,
      data: {
        jobs: enrichedJobs,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          pages: Math.ceil(total / limitNum) || 1,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getJobById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const job = await JobMaster.findOne({ _id: id, organizationId })
      .populate('clientId', 'name businessName clientCode pan mobile email alternateMobile secondaryEmail designation tagId')
      .populate('workMasterId', 'workName category timeline defaultPriority')
      .populate('clientWorkMappingId', 'mappingCode workGivenDate')
      .populate('employeeId', 'name employeeCode designation email mobile')
      .populate('assignedBy', 'name email')
      .populate('submittedBy', 'name email')
      .populate('reviewedBy', 'name email')
      .populate('workPushedBy', 'name email');

    if (!job) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const [enriched] = await attachSwitchHistory(organizationId, [job]);

    if (!isAdminRole(req.user!.role)) {
      const empId = req.user!.employeeId ? String(req.user!.employeeId) : '';
      const primaryId = String(enriched.employeeId?._id || enriched.employeeId || '');
      const inList = Array.isArray(enriched.employeeIds) && enriched.employeeIds.map(String).includes(empId);
      const inActiveAssign =
        Array.isArray(enriched.employeeAssignments) &&
        enriched.employeeAssignments.some(
          (a: any) =>
            String(a.employeeId?._id || a.employeeId || '') === empId && a.isActive !== false
        );
      if (!empId || enriched.status === 'Unassigned' || (primaryId !== empId && !inList && !inActiveAssign)) {
        res.status(403).json({
          success: false,
          message: 'Forbidden: you can only access jobs assigned to you.',
        });
        return;
      }
    }

    res.json({
      success: true,
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

export const createJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = jobMasterCreateSchema.parse(req.body);

    const [client, workMaster, employee] = await Promise.all([
      Client.findOne({ _id: validated.clientId, organizationId }),
      WorkMaster.findOne({ _id: validated.workMasterId, organizationId }),
      Employee.findOne({ _id: validated.employeeId, organizationId }),
    ]);

    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }
    if (!workMaster) {
      res.status(404).json({ success: false, message: 'Work template not found' });
      return;
    }
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const periodValue = validated.period?.trim() || null;

    const [existingActiveJob, existingSamePeriodJob, existingSamePeriodClientJobs, existingActiveWork] = await Promise.all([
      JobMaster.findOne({
        organizationId,
        clientId: client._id,
        workMasterId: workMaster._id,
        status: { $ne: 'Completed' },
      }),
      periodValue
        ? JobMaster.findOne({
            organizationId,
            clientId: client._id,
            workMasterId: workMaster._id,
            period: periodValue,
          })
        : Promise.resolve(null),
      periodValue && workMaster.taxId
        ? JobMaster.find({
            organizationId,
            clientId: client._id,
            period: periodValue,
          }).populate('workMasterId', 'workName taxId')
        : Promise.resolve([]),
      WorkAssignment.findOne({
        organizationId,
        clientId: client._id,
        workMasterId: workMaster._id,
        status: { $nin: ['Completed', 'Filed', 'Cancelled'] },
      }),
    ]);

    if (existingSamePeriodJob) {
      res.status(409).json({
        success: false,
        message: `"${workMaster.workName}" for ${periodValue} is already assigned for ${client.name}.`,
      });
      return;
    }

    const existingSameTaxJob = (existingSamePeriodClientJobs as any[]).find(
      (j) => j.workMasterId?.taxId && String(j.workMasterId.taxId) === String(workMaster.taxId)
    );
    if (existingSameTaxJob) {
      res.status(409).json({
        success: false,
        message: `A work under the same Tax ("${existingSameTaxJob.workMasterId?.workName}") for ${periodValue} is already assigned to ${client.name}.`,
      });
      return;
    }

    if (existingActiveJob || existingActiveWork) {
      res.status(409).json({
        success: false,
        message: `"${workMaster.workName}" is currently active for ${client.name}. Complete it before assigning a new period.`,
      });
      return;
    }

    const existingJobs = await JobMaster.find({ organizationId }).select('jobCode');
    const year = new Date().getFullYear();
    const prefix = `JOB-${year}-`;
    let maxSeq = 0;
    for (const j of existingJobs) {
      if (typeof j.jobCode === 'string' && j.jobCode.startsWith(prefix)) {
        const num = parseInt(j.jobCode.slice(prefix.length), 10);
        if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
      }
    }
    const jobCode = `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;

    const job = await JobMaster.create({
      organizationId,
      jobCode,
      clientId: client._id,
      workMasterId: workMaster._id,
      employeeId: employee._id,
      employeeIds: [employee._id],
      selectedEmployeeIds: [employee._id],
      period: periodValue,
      assignedBy: req.user!.userId,
      assignedAt: validated.assignedAt ? new Date(validated.assignedAt) : new Date(),
      dueDate: validated.dueDate ? new Date(validated.dueDate) : null,
      priority: validated.priority || workMaster.defaultPriority || 'Medium',
      status: 'Assigned',
      remarks: validated.remarks || null,
      isWorkPushed: false,
    });

    await upsertJobAssignment(organizationId, job._id.toString(), employee._id.toString(), {
      assignedBy: req.user!.userId,
      assignmentType: 'Primary',
      resetAcceptance: true,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Job ${jobCode} (${workMaster.workName}) assigned to ${employee.name} for ${client.name}`,
      entityType: 'JobMaster',
      entityId: job._id.toString(),
      icon: 'briefcase',
      color: 'blue',
    });

    if (employee.userId) {
      await Notification.create({
        organizationId,
        userId: employee.userId,
        type: 'info',
        title: 'New Job Assigned',
        message: `Job ${jobCode}: ${workMaster.workName} for ${client.name} has been assigned to you.`,
        relatedEntity: {
          entityType: 'job',
          entityId: job._id.toString(),
        },
      });
    }

    res.status(201).json({
      success: true,
      message: 'Job created and assigned successfully',
      data: job,
    });
  } catch (error) {
    next(error);
  }
};

export const startJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    // Hard gate: Work cannot move forward / be submitted while blocking missing documents are unresolved
    const openBlockingDocs = await DocumentRequest.find({
      organizationId,
      jobId: existing._id,
      blocksWork: true,
      status: 'Open',
    });
    if (openBlockingDocs.length > 0) {
      const names = openBlockingDocs.map((d: any) => d.documentName).join(', ');
      res.status(400).json({
        success: false,
        message: `Work cannot proceed or be submitted while required document(s) are still missing: ${names}. Please wait until the document is received and marked resolved.`,
      });
      return;
    }

    if (!existing.employeeId) {
      res.status(400).json({
        success: false,
        message: 'Please assign an employee to this job before starting it.',
      });
      return;
    }

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        status: 'In Progress',
        isWorkPushed: false,
      },
      { new: true }
    );

    res.json({
      success: true,
      message: 'Job marked as In Progress',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const submitJobCompletion = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobSubmitCompletionSchema.parse(req.body);

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    // Hard gate: Work cannot move forward / be submitted while blocking missing documents are unresolved
    const openBlockingDocs = await DocumentRequest.find({
      organizationId,
      jobId: existing._id,
      blocksWork: true,
      status: 'Open',
    });
    if (openBlockingDocs.length > 0) {
      const names = openBlockingDocs.map((d: any) => d.documentName).join(', ');
      res.status(400).json({
        success: false,
        message: `Work cannot proceed or be submitted while required document(s) are still missing: ${names}. Please wait until the document is received and marked resolved.`,
      });
      return;
    }

    const activeEmpIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    if (activeEmpIds.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Please assign an employee to this job before submitting it.',
      });
      return;
    }

    const now = new Date();
    const completedAt = validated.completedAt ? new Date(validated.completedAt) : now;
    const submittedAt = validated.submittedAt ? new Date(validated.submittedAt) : now;
    const isMultiEmployee = activeEmpIds.length > 1;
    const callerEmpId = req.user!.employeeId ? String(req.user!.employeeId) : null;
    const scope: 'My Part' | 'Full Job' =
      validated.submissionScope || (isMultiEmployee ? 'My Part' : 'Full Job');
    const remarksText = validated.submissionRemarks?.trim() || null;

    if (callerEmpId && !isAdminRole(req.user!.role)) {
      const myAssign = await JobEmployeeAssignment.findOne({
        organizationId,
        jobId: existing._id,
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

      if (myAssign.assignmentType === 'Doc Only') {
        res.status(403).json({
          success: false,
          message: 'You are assigned to this job for Documents Only (add/modify docs). Only work assignees can submit this job for approval.',
        });
        return;
      }

      if (myAssign.acceptanceStatus !== 'Accepted') {
        res.status(400).json({
          success: false,
          message: 'Please accept this job before submitting your work.',
        });
        return;
      }

      await JobEmployeeAssignment.findOneAndUpdate(
        { _id: myAssign._id, organizationId },
        {
          workStatus: 'Submitted',
          submittedAt,
          submissionScope: scope,
          submissionRemarks: remarksText,
        }
      );
    }

    // Check how many active work assignees (excluding Doc Only helpers) have now submitted their part
    const allActiveAssignments = await JobEmployeeAssignment.find({
      organizationId,
      jobId: existing._id,
      isActive: true,
    });
    const workAssignments = allActiveAssignments.filter((a: any) => a.assignmentType !== 'Doc Only');
    const submittedCount = workAssignments.filter(
      (a: any) => a.workStatus === 'Submitted' || a.workStatus === 'Completed'
    ).length;
    const totalActiveCount = Math.max(workAssignments.length, 1);
    const isMultiWorkAssignee = totalActiveCount > 1;
    const allTeamSubmitted = totalActiveCount > 0 && submittedCount >= totalActiveCount;
    const shouldMoveJobToReview = !isMultiWorkAssignee || scope === 'Full Job' || allTeamSubmitted;

    const jobUpdate: Record<string, any> = {
      isWorkPushed: false,
    };
    if (shouldMoveJobToReview) {
      jobUpdate.status = 'Submitted for Review';
      jobUpdate.completedAt = completedAt;
      jobUpdate.submittedAt = submittedAt;
      jobUpdate.submittedBy = req.user!.userId;
      jobUpdate.submissionRemarks = remarksText || existing.submissionRemarks || null;
    } else if (existing.status === 'Assigned') {
      jobUpdate.status = 'In Progress';
    }

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      jobUpdate,
      { new: true }
    );

    const actionMessage = shouldMoveJobToReview
      ? isMultiEmployee && allTeamSubmitted && scope === 'My Part'
        ? `${req.user!.name} completed their part on Job ${existing.jobCode} (${submittedCount}/${totalActiveCount} done) - job sent for CA Final Approval`
        : `${req.user!.name} submitted Job ${existing.jobCode} for CA Final Approval${remarksText ? `: ${remarksText}` : ''}`
      : `${req.user!.name} marked their part done on Job ${existing.jobCode} (${submittedCount}/${totalActiveCount} submitted)${remarksText ? `: ${remarksText}` : ''}`;

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: actionMessage,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'send',
      color: shouldMoveJobToReview ? 'amber' : 'blue',
    });

    await notifyAdmins(
      organizationId,
      shouldMoveJobToReview
        ? `Ready for Final Approval: ${existing.jobCode}`
        : `Part Completed: ${existing.jobCode} (${submittedCount}/${totalActiveCount})`,
      actionMessage,
      { entityType: 'job', entityId: existing._id.toString() },
      req.user!.userId
    );

    res.json({
      success: true,
      message: shouldMoveJobToReview
        ? `Job ${existing.jobCode} submitted for Admin (CA) final approval!`
        : `Your part is marked Done (${submittedCount}/${totalActiveCount} team members submitted). Admin has been notified.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const reviewAndAcceptJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobReviewAcceptSchema.parse(req.body);
    const decision = validated.decision || 'approve';

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const activeEmpIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    if (activeEmpIds.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Please assign an employee to this job before reviewing it.',
      });
      return;
    }

    const now = new Date();
    const reviewedAt = validated.reviewedAt ? new Date(validated.reviewedAt) : now;

    if (decision === 'revision') {
      const updated = await JobMaster.findOneAndUpdate(
        { _id: id, organizationId },
        {
          status: 'In Progress',
          reviewedBy: req.user!.userId,
          reviewedAt,
          reviewRemarks: validated.reviewRemarks?.trim() || 'Sent back by Admin for revision',
          isWorkPushed: false,
        },
        { new: true }
      );

      await JobEmployeeAssignment.updateMany(
        { organizationId, jobId: existing._id, isActive: true, workStatus: 'Submitted' },
        { workStatus: 'In Progress' }
      );

      await ActivityLog.create({
        organizationId,
        actorId: req.user!.userId,
        actorName: req.user!.name,
        action: `Admin (CA) sent Job ${existing.jobCode} back for revision${validated.reviewRemarks ? `: ${validated.reviewRemarks}` : ''}`,
        entityType: 'JobMaster',
        entityId: existing._id.toString(),
        icon: 'rotate-ccw',
        color: 'amber',
      });

      const assignedEmps = await Employee.find({ organizationId, _id: { $in: activeEmpIds } });
      for (const emp of assignedEmps) {
        if (emp.userId) {
          await Notification.create({
            organizationId,
            userId: emp.userId,
            type: 'warning',
            title: `Revision Requested: ${existing.jobCode}`,
            message: `${req.user!.name} sent Job ${existing.jobCode} back for revision.${validated.reviewRemarks ? ` Remarks: ${validated.reviewRemarks}` : ''}`,
            relatedEntity: { entityType: 'job', entityId: existing._id.toString() },
          });
        }
      }

      res.json({
        success: true,
        message: `Job ${existing.jobCode} sent back to team for revision`,
        data: updated,
      });
      return;
    }

    // Final Approval -> Completed
    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        status: 'Completed',
        completedAt: existing.completedAt || now,
        submittedAt: existing.submittedAt || now,
        reviewedBy: req.user!.userId,
        reviewedAt,
        reviewRemarks: validated.reviewRemarks || null,
        isWorkPushed: false,
      },
      { new: true }
    );

    await JobEmployeeAssignment.updateMany(
      { organizationId, jobId: existing._id, isActive: true },
      { workStatus: 'Completed' }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Admin (CA) gave final approval and marked Job ${existing.jobCode} Completed`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'check-circle',
      color: 'green',
    });

    const assignedEmps = await Employee.find({ organizationId, _id: { $in: activeEmpIds } });
    for (const emp of assignedEmps) {
      if (emp.userId) {
        await Notification.create({
          organizationId,
          userId: emp.userId,
          type: 'success',
          title: `Job Approved & Completed: ${existing.jobCode}`,
          message: `${req.user!.name} approved and closed Job ${existing.jobCode}.`,
          relatedEntity: { entityType: 'job', entityId: existing._id.toString() },
        });
      }
    }

    res.json({
      success: true,
      message: 'Job approved and marked as Completed',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const reopenEmployeeAssignment = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const employeeId = String(req.body?.employeeId || '').trim();
    const remarks = String(req.body?.remarks || '').trim();

    if (!employeeId) {
      res.status(400).json({ success: false, message: 'employeeId is required' });
      return;
    }

    const [job, employee] = await Promise.all([
      JobMaster.findOne({ _id: id, organizationId }),
      Employee.findOne({ _id: employeeId, organizationId }),
    ]);

    if (!job) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const assignment = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: job._id,
      employeeId: employee._id,
      isActive: true,
    });

    if (!assignment) {
      res.status(404).json({
        success: false,
        message: `${employee.name} is not actively assigned to this job.`,
      });
      return;
    }

    const updatedAssignment = await JobEmployeeAssignment.findOneAndUpdate(
      { _id: assignment._id, organizationId },
      {
        workStatus: 'In Progress',
        submittedAt: null,
        submissionScope: null,
        submissionRemarks: null,
      },
      { new: true }
    );

    if (job.status === 'Submitted for Review' || job.status === 'Completed') {
      await JobMaster.findOneAndUpdate(
        { _id: job._id, organizationId },
        {
          status: 'In Progress',
          reviewRemarks: remarks || `Reopened for ${employee.name} by Admin`,
        }
      );
    }

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Admin reopened ${employee.name}'s task on Job ${job.jobCode}${remarks ? ` (${remarks})` : ''}`,
      entityType: 'JobMaster',
      entityId: job._id.toString(),
      icon: 'rotate-ccw',
      color: 'amber',
    });

    if (employee.userId) {
      await Notification.create({
        organizationId,
        userId: employee.userId,
        type: 'warning',
        title: `Task Reopened: ${job.jobCode}`,
        message: `${req.user!.name} reopened your task on Job ${job.jobCode}.${remarks ? ` Note: ${remarks}` : ''} You can now log updates and resubmit.`,
        relatedEntity: { entityType: 'job', entityId: job._id.toString() },
      });
    }

    res.json({
      success: true,
      message: `Reopened ${employee.name}'s task on ${job.jobCode}`,
      data: updatedAssignment,
    });
  } catch (error) {
    next(error);
  }
};

export const toggleWorkPushFlag = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobWorkPushSchema.parse(req.body);

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    if (!existing.employeeId) {
      res.status(400).json({
        success: false,
        message: 'Please assign an employee to this job before starting it.',
      });
      return;
    }

    if (validated.isWorkPushed && !validated.workPushReason) {
      res.status(400).json({
        success: false,
        message: 'Please provide a problem reason for flagging Work Push.',
      });
      return;
    }

    const updateData: any = {
      isWorkPushed: validated.isWorkPushed,
      workPushReason: validated.isWorkPushed ? validated.workPushReason : null,
      workPushedAt: validated.isWorkPushed ? new Date() : null,
      workPushedBy: validated.isWorkPushed ? req.user!.userId : null,
    };

    if (existing.status !== 'Completed') {
      updateData.status = validated.isWorkPushed ? 'Paused' : 'In Progress';
    }

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      updateData,
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: validated.isWorkPushed
        ? `Work Push flagged on Job ${existing.jobCode}: ${validated.workPushReason}`
        : `Work Push cleared on Job ${existing.jobCode}`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'alert-triangle',
      color: validated.isWorkPushed ? 'red' : 'blue',
    });

    res.json({
      success: true,
      message: validated.isWorkPushed ? 'Work Push flag enabled' : 'Work Push flag cleared',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const switchJobEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobSwitchEmployeeSchema.parse(req.body);
    const transferType = validated.transferType || 'Complete';
    const callerIsAdmin = isAdminRole(req.user!.role);
    const initiatedByRole = callerIsAdmin ? 'Admin' : 'Employee';
    const transferScope: 'single' | 'all' =
      callerIsAdmin && transferType === 'Complete' && validated.transferScope === 'all'
        ? 'all'
        : 'single';

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const currentEmployeeIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    let sourceEmployeeId = validated.fromEmployeeId || existing.employeeId || currentEmployeeIds[0];

    // If an Employee initiates a transfer, they can only transfer from themselves on an active assignment
    if (!callerIsAdmin) {
      const callerEmpId = req.user!.employeeId;
      if (!callerEmpId) {
        res.status(403).json({
          success: false,
          message: 'Your user account is not linked to an Employee profile. Please contact Admin.',
        });
        return;
      }
      if (!currentEmployeeIds.includes(String(callerEmpId))) {
        res.status(403).json({
          success: false,
          message: 'You can only transfer jobs that are currently assigned to you.',
        });
        return;
      }
      const callerAssign = await JobEmployeeAssignment.findOne({
        organizationId,
        jobId: existing._id,
        employeeId: String(callerEmpId),
        isActive: true,
      });
      if (callerAssign?.assignmentType === 'Doc Only') {
        res.status(403).json({
          success: false,
          message: 'You are assigned to this job for Documents Only and cannot transfer this job.',
        });
        return;
      }
      if (
        callerAssign?.workStatus === 'Submitted' ||
        callerAssign?.workStatus === 'Completed' ||
        existing.status === 'Submitted for Review' ||
        existing.status === 'Completed'
      ) {
        res.status(403).json({
          success: false,
          message: 'Your work on this job is already submitted and locked. Only Admin can reopen or reassign it.',
        });
        return;
      }
      sourceEmployeeId = String(callerEmpId);
    }

    const sourceIdsToReplace: string[] =
      transferScope === 'all'
        ? Array.from(new Set(currentEmployeeIds.filter((eid) => String(eid) !== String(validated.toEmployeeId))))
        : sourceEmployeeId
        ? [String(sourceEmployeeId)]
        : [];

    if (sourceIdsToReplace.length === 0) {
      res.status(400).json({
        success: false,
        message: 'No employee is currently assigned to transfer from.',
      });
      return;
    }

    if (transferScope === 'single' && String(sourceEmployeeId) === String(validated.toEmployeeId)) {
      res.status(400).json({
        success: false,
        message: 'Please select a different employee to transfer the job to.',
      });
      return;
    }

    const [fromEmployees, toEmployee, jobAssignments] = await Promise.all([
      Employee.find({ _id: { $in: sourceIdsToReplace }, organizationId }),
      Employee.findOne({ _id: validated.toEmployeeId, organizationId }),
      JobEmployeeAssignment.find({ organizationId, jobId: existing._id }),
    ]);

    const fromEmpById = new Map<string, any>(
      (fromEmployees as any[]).map((e) => [String(e._id || e.id), e])
    );
    const fromEmployee = fromEmpById.get(String(sourceIdsToReplace[0])) || null;

    if (!toEmployee) {
      res.status(404).json({ success: false, message: 'Target employee not found' });
      return;
    }

    const assignmentByEmpId = new Map<string, any>(
      jobAssignments.map((a: any) => [String(a.employeeId?._id || a.employeeId), a])
    );
    const fromAssignRec = assignmentByEmpId.get(String(sourceIdsToReplace[0]));
    const toAssignRec = assignmentByEmpId.get(String(toEmployee._id));

    // Rule 1: Cannot reassign / transfer to an employee who already rejected this job
    if (toAssignRec?.acceptanceStatus === 'Rejected') {
      res.status(400).json({
        success: false,
        message: `${toEmployee.name} previously rejected this job and cannot be reassigned to it.`,
      });
      return;
    }

    // Rule 2: Cannot transfer to an employee who is already actively assigned to this job
    const isTargetAlreadyAssigned =
      currentEmployeeIds.includes(String(toEmployee._id)) ||
      (toAssignRec && toAssignRec.isActive !== false && toAssignRec.acceptanceStatus !== 'Rejected');
    if (isTargetAlreadyAssigned) {
      res.status(400).json({
        success: false,
        message: `${toEmployee.name} is already assigned to this job. Please select another employee.`,
      });
      return;
    }

    // Rule 3: Cannot Partial Transfer from an employee who rejected the job
    if (transferScope === 'single' && fromAssignRec?.acceptanceStatus === 'Rejected' && transferType === 'Partial') {
      res.status(400).json({
        success: false,
        message: `Cannot do a Partial Transfer from ${fromEmployee?.name || 'this employee'} because they rejected this job. Use Complete Transfer to replace them.`,
      });
      return;
    }

    // Resolve works to assign to target employee
    const jobWorkIds: string[] =
      Array.isArray(existing.workMasterIds) && existing.workMasterIds.length > 0
        ? existing.workMasterIds.map(String)
        : existing.workMasterId
        ? [String(existing.workMasterId)]
        : [];
    const jobWorkSet = new Set(jobWorkIds);
    const requestedWorkIds = Array.isArray(validated.workMasterIds)
      ? Array.from(new Set(validated.workMasterIds.map(String))).filter((wid) => jobWorkSet.has(wid))
      : [];

    // Complete Transfer removes source employee(s) so they can no longer work on this job;
    // Partial Transfer keeps source employee AND adds target employee as a co-worker.
    let nextEmployeeIds: string[];
    if (transferType === 'Partial') {
      nextEmployeeIds = Array.from(
        new Set([...currentEmployeeIds, String(sourceEmployeeId), String(toEmployee._id)])
      );
    } else if (transferScope === 'all') {
      nextEmployeeIds = [String(toEmployee._id)];
    } else {
      nextEmployeeIds = Array.from(
        new Set(
          currentEmployeeIds
            .filter((eid) => String(eid) !== String(sourceEmployeeId))
            .concat([String(toEmployee._id)])
        )
      );
    }

    const nextSelectedPoolIds = Array.from(
      new Set([
        ...(Array.isArray(existing.selectedEmployeeIds) ? existing.selectedEmployeeIds.map(String) : []),
        ...nextEmployeeIds,
      ])
    );

    const switchedAt = validated.switchedAt ? new Date(validated.switchedAt) : new Date();

    let primarySwitchLog: any = null;
    for (const srcId of sourceIdsToReplace) {
      const log = await JobSwitchLog.create({
        organizationId,
        jobId: existing._id,
        fromEmployeeId: srcId,
        toEmployeeId: toEmployee._id,
        switchedBy: req.user!.userId,
        switchedAt,
        transferType,
        initiatedByRole,
        reason:
          transferScope === 'all' && sourceIdsToReplace.length > 1
            ? `[Entire Job Transfer] ${validated.reason}`
            : validated.reason,
      });
      if (!primarySwitchLog) primarySwitchLog = log;
    }

    // Update JobEmployeeAssignment records
    if (transferType === 'Complete') {
      for (const srcId of sourceIdsToReplace) {
        const existingFromAssign = await JobEmployeeAssignment.findOne({
          organizationId,
          jobId: existing._id,
          employeeId: srcId,
        });
        if (existingFromAssign) {
          await JobEmployeeAssignment.updateMany(
            { organizationId, jobId: existing._id, employeeId: srcId },
            {
              isActive: false,
              removedAt: switchedAt,
              removedReason: `Completely transferred to ${toEmployee.name}: ${validated.reason}`,
            }
          );
        } else {
          await JobEmployeeAssignment.create({
            organizationId,
            jobId: existing._id,
            employeeId: srcId,
            assignmentType: 'Primary',
            acceptanceStatus: 'Pending',
            workStatus: 'Not Started',
            isActive: false,
            removedAt: switchedAt,
            removedReason: `Completely transferred to ${toEmployee.name}: ${validated.reason}`,
          });
        }
      }
    } else {
      // Ensure source employee still has an active assignment row
      const existingFromAssign = await JobEmployeeAssignment.findOne({
        organizationId,
        jobId: existing._id,
        employeeId: sourceEmployeeId,
      });
      if (!existingFromAssign) {
        await JobEmployeeAssignment.create({
          organizationId,
          jobId: existing._id,
          employeeId: sourceEmployeeId,
          assignmentType: 'Primary',
          acceptanceStatus: 'Accepted',
          workStatus: 'In Progress',
          isActive: true,
        });
      }
    }

    const inheritedWorkIds =
      requestedWorkIds.length > 0
        ? requestedWorkIds
        : transferScope === 'all'
        ? jobWorkIds.length > 0
          ? jobWorkIds
          : undefined
        : Array.isArray(fromAssignRec?.assignedWorkIds) && fromAssignRec.assignedWorkIds.length > 0
        ? fromAssignRec.assignedWorkIds.map(String)
        : undefined;

    await upsertJobAssignment(organizationId, existing._id.toString(), toEmployee._id.toString(), {
      assignedBy: req.user!.userId,
      assignmentType: transferType === 'Partial' ? 'Partial' : 'Transferred',
      resetAcceptance: true,
      ...(inheritedWorkIds ? { assignedWorkIds: inheritedWorkIds } : {}),
    });

    const nextPrimaryEmployeeId =
      transferScope === 'all'
        ? toEmployee._id
        : transferType === 'Complete'
        ? String(existing.employeeId) === String(sourceEmployeeId)
          ? toEmployee._id
          : existing.employeeId || toEmployee._id
        : existing.employeeId || sourceEmployeeId;

    // Synchronize JobMaster.status with the actual remaining active assignments
    const postTransferActiveAssigns = await JobEmployeeAssignment.find({
      organizationId,
      jobId: existing._id,
      isActive: true,
    });
    const anyActiveWorking = postTransferActiveAssigns.some(
      (a: any) =>
        a.acceptanceStatus === 'Accepted' &&
        (a.workStatus === 'In Progress' || a.workStatus === 'Submitted' || a.workStatus === 'Completed')
    );
    const nextJobStatus =
      existing.status === 'Completed'
        ? 'Completed'
        : anyActiveWorking
        ? 'In Progress'
        : 'Assigned';

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: nextPrimaryEmployeeId,
        employeeIds: nextEmployeeIds,
        selectedEmployeeIds: nextSelectedPoolIds,
        isWorkPushed: false,
        workPushReason: null,
        status: nextJobStatus,
      },
      { new: true }
    );

    const transferLabel =
      transferType === 'Partial'
        ? 'Partially shared'
        : transferScope === 'all' && sourceIdsToReplace.length > 1
        ? 'Transferred entire job'
        : 'Completely transferred';

    const replacedNames = sourceIdsToReplace
      .map((sid) => fromEmpById.get(sid)?.name || 'Previous Employee')
      .join(', ');

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `${transferLabel} Job ${existing.jobCode} from ${replacedNames} to ${toEmployee.name} [${initiatedByRole}] (Reason: ${validated.reason})`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'repeat',
      color: transferType === 'Partial' ? 'blue' : 'purple',
    });

    if (toEmployee.userId) {
      await Notification.create({
        organizationId,
        userId: toEmployee.userId,
        type: 'info',
        title: transferType === 'Partial' ? 'Job Shared With You (Partial Transfer)' : 'Job Transferred to You',
        message: `Job ${existing.jobCode} has been ${transferType === 'Partial' ? 'partially shared' : 'completely transferred'} to you from ${replacedNames} by ${req.user!.name}. Reason: ${validated.reason}`,
        relatedEntity: {
          entityType: 'job',
          entityId: existing._id.toString(),
        },
      });
    }

    if (transferType === 'Complete') {
      for (const srcId of sourceIdsToReplace) {
        const srcEmp = fromEmpById.get(srcId);
        if (srcEmp?.userId && String(srcEmp.userId) !== String(req.user!.userId)) {
          await Notification.create({
            organizationId,
            userId: srcEmp.userId,
            type: 'warning',
            title: 'Job Completely Transferred Out',
            message: `Job ${existing.jobCode} has been completely transferred to ${toEmployee.name} by ${req.user!.name}. You no longer have access to work on this job.`,
            relatedEntity: {
              entityType: 'job',
              entityId: existing._id.toString(),
            },
          });
        }
      }
    }

    // Notify Admins whenever an Employee initiates a transfer so all activity is clearly visible
    if (!callerIsAdmin) {
      await notifyAdmins(
        organizationId,
        `Employee ${transferType} Transfer: ${existing.jobCode}`,
        `${req.user!.name} ${transferType === 'Partial' ? 'partially shared' : 'completely transferred'} Job ${existing.jobCode} to ${toEmployee.name}. Reason: ${validated.reason}`,
        { entityType: 'job', entityId: existing._id.toString() },
        req.user!.userId
      );
    }

    res.json({
      success: true,
      message:
        transferType === 'Partial'
          ? `Job partially shared with ${toEmployee.name} (${fromEmployee?.name || 'current employee'} remains assigned)`
          : transferScope === 'all' && sourceIdsToReplace.length > 1
          ? `Entire job transferred from ${replacedNames} to ${toEmployee.name} (awaiting their acceptance)`
          : `Job completely transferred from ${replacedNames} to ${toEmployee.name} (awaiting their acceptance)`,
      data: {
        job: updated,
        switchLog: primarySwitchLog,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const revokeEmployeeFromJob = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobRevokeEmployeeSchema.parse(req.body);
    const targetEmpId = String(validated.employeeId);

    const [existing, employee] = await Promise.all([
      JobMaster.findOne({ _id: id, organizationId }),
      Employee.findOne({ _id: targetEmpId, organizationId }),
    ]);

    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }
    if (existing.status === 'Completed') {
      res.status(400).json({
        success: false,
        message: 'Cannot revoke access on a completed job.',
      });
      return;
    }

    const currentEmployeeIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    const activeAssign = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: existing._id,
      employeeId: targetEmpId,
      isActive: true,
    });

    if (!currentEmployeeIds.includes(targetEmpId) && !activeAssign) {
      res.status(400).json({
        success: false,
        message: `${employee.name} is not currently assigned to this job.`,
      });
      return;
    }

    const isDocOnly = activeAssign?.assignmentType === 'Doc Only';
    const hasStartedOrAccepted =
      !isDocOnly &&
      (activeAssign?.acceptanceStatus === 'Accepted' ||
        ['In Progress', 'Submitted', 'Completed'].includes(activeAssign?.workStatus || ''));

    const reasonText = validated.reason?.trim() || '';
    if (hasStartedOrAccepted && reasonText.length < 3) {
      res.status(400).json({
        success: false,
        message: `Please provide a reason (at least 3 characters) to revoke ${employee.name}'s access because they have already accepted or started this job.`,
      });
      return;
    }

    const finalReason =
      reasonText ||
      (isDocOnly
        ? 'Documents-Only access removed by Admin'
        : activeAssign?.acceptanceStatus === 'Rejected'
        ? activeAssign.rejectionReason
          ? `Rejected: ${activeAssign.rejectionReason}`
          : 'Rejected by employee'
        : 'Assignment withdrawn by Admin');

    const now = new Date();
    await JobEmployeeAssignment.updateMany(
      { organizationId, jobId: existing._id, employeeId: targetEmpId, isActive: true },
      {
        isActive: false,
        removedAt: now,
        removedReason: finalReason,
      }
    );

    const nextEmployeeIds = currentEmployeeIds.filter((eid) => String(eid) !== targetEmpId);
    const nextPrimaryEmployeeId =
      nextEmployeeIds.length > 0
        ? String(existing.employeeId) === targetEmpId
          ? nextEmployeeIds[0]
          : existing.employeeId || nextEmployeeIds[0]
        : null;

    let nextJobStatus = existing.status;
    if (nextEmployeeIds.length === 0) {
      nextJobStatus = 'Unassigned';
    } else {
      const remainingActive = await JobEmployeeAssignment.find({
        organizationId,
        jobId: existing._id,
        isActive: true,
      });
      const anyStillWorking = remainingActive.some(
        (a: any) =>
          a.acceptanceStatus === 'Accepted' &&
          (a.workStatus === 'In Progress' || a.workStatus === 'Submitted')
      );
      if (!anyStillWorking && existing.status !== 'Unassigned') {
        nextJobStatus = 'Assigned';
      }
    }

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: nextPrimaryEmployeeId,
        employeeIds: nextEmployeeIds,
        status: nextJobStatus,
      },
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: hasStartedOrAccepted
        ? `Admin revoked ${employee.name}'s access on Job ${existing.jobCode} (Reason: ${finalReason})`
        : `Admin withdrew ${employee.name}'s assignment on Job ${existing.jobCode}${reasonText ? ` (${reasonText})` : ''}`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'user-minus',
      color: hasStartedOrAccepted ? 'red' : 'amber',
    });

    if (employee.userId) {
      await Notification.create({
        organizationId,
        userId: employee.userId,
        type: 'warning',
        title: hasStartedOrAccepted ? 'Job Access Revoked' : 'Job Assignment Withdrawn',
        message: hasStartedOrAccepted
          ? `Your access to Job ${existing.jobCode} has been revoked by ${req.user!.name}. Reason: ${finalReason}`
          : `Your pending assignment on Job ${existing.jobCode} was withdrawn by ${req.user!.name}.`,
        relatedEntity: {
          entityType: 'job',
          entityId: existing._id.toString(),
        },
      });
    }

    res.json({
      success: true,
      message: isDocOnly
        ? `Removed ${employee.name}'s Documents-Only access from ${existing.jobCode}.`
        : hasStartedOrAccepted
        ? `Revoked ${employee.name}'s access from ${existing.jobCode}.`
        : `Withdrew ${employee.name}'s pending assignment from ${existing.jobCode}.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const assignDocOnlyEmployee = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobAssignDocOnlySchema.parse(req.body);
    const targetEmpId = String(validated.employeeId);
    const noteText = validated.note?.trim() || '';

    const [existing, employee] = await Promise.all([
      JobMaster.findOne({ _id: id, organizationId }),
      Employee.findOne({ _id: targetEmpId, organizationId }),
    ]);

    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }
    if (existing.status === 'Completed') {
      res.status(400).json({
        success: false,
        message: 'Cannot assign document access on a completed job.',
      });
      return;
    }

    const existingAssign = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: existing._id,
      employeeId: targetEmpId,
    });

    if (existingAssign?.isActive && existingAssign.assignmentType !== 'Doc Only') {
      res.status(400).json({
        success: false,
        message: `${employee.name} is already assigned to work on this job (and already has document access).`,
      });
      return;
    }

    const currentEmployeeIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    const nextEmployeeIds = Array.from(new Set([...currentEmployeeIds, targetEmpId]));
    const nextSelectedPoolIds = Array.from(
      new Set([
        ...(Array.isArray(existing.selectedEmployeeIds) ? existing.selectedEmployeeIds.map(String) : []),
        ...nextEmployeeIds,
      ])
    );

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: existing.employeeId || targetEmpId,
        employeeIds: nextEmployeeIds,
        selectedEmployeeIds: nextSelectedPoolIds,
        status: existing.status === 'Unassigned' ? 'Assigned' : existing.status,
      },
      { new: true }
    );

    await upsertJobAssignment(organizationId, existing._id.toString(), targetEmpId, {
      assignedBy: req.user!.userId,
      assignmentType: 'Doc Only',
      assignedWorkIds: null,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Admin assigned ${employee.name} for Documents Only (add/modify docs) on Job ${existing.jobCode}${noteText ? ` - ${noteText}` : ''}`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'file-text',
      color: 'blue',
    });

    if (employee.userId) {
      await Notification.create({
        organizationId,
        userId: employee.userId,
        type: 'info',
        title: `Documents-Only Access: ${existing.jobCode}`,
        message: `${req.user!.name} assigned you to add or modify documents on Job ${existing.jobCode}.${noteText ? ` Note: ${noteText}` : ''}`,
        relatedEntity: {
          entityType: 'job',
          entityId: existing._id.toString(),
        },
      });
    }

    res.json({
      success: true,
      message: `${employee.name} assigned for Documents Only on ${existing.jobCode}.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const assignEmployeeToJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = jobAssignEmployeeSchema.parse(req.body);

    const [existing, employee] = await Promise.all([
      JobMaster.findOne({ _id: id, organizationId }),
      Employee.findOne({ _id: validated.employeeId, organizationId }),
    ]);

    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const prevAssignment = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: existing._id,
      employeeId: employee._id,
    });
    if (prevAssignment?.acceptanceStatus === 'Rejected') {
      res.status(400).json({
        success: false,
        message: `${employee.name} previously rejected this job and cannot be reassigned to it.`,
      });
      return;
    }

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: employee._id,
        employeeIds: Array.from(new Set([...(Array.isArray(existing.employeeIds) ? existing.employeeIds.map(String) : []), String(employee._id)])),
        selectedEmployeeIds: Array.from(new Set([...(Array.isArray(existing.selectedEmployeeIds) ? existing.selectedEmployeeIds.map(String) : []), String(employee._id)])),
        assignedBy: req.user!.userId,
        assignedAt: new Date(),
        dueDate: validated.dueDate ? new Date(validated.dueDate) : existing.dueDate,
        priority: validated.priority || existing.priority || 'Medium',
        remarks: validated.remarks !== undefined ? validated.remarks : existing.remarks,
        status: existing.status === 'Unassigned' ? 'Assigned' : existing.status,
      },
      { new: true }
    );

    await upsertJobAssignment(organizationId, existing._id.toString(), employee._id.toString(), {
      assignedBy: req.user!.userId,
      assignmentType: 'Primary',
      resetAcceptance: true,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Job ${existing.jobCode} handed over to ${employee.name}`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'user-check',
      color: 'blue',
    });

    if (employee.userId) {
      await Notification.create({
        organizationId,
        userId: employee.userId,
        type: 'info',
        title: 'New Job Assigned',
        message: `Job ${existing.jobCode} has been assigned to you.`,
        relatedEntity: {
          entityType: 'job',
          entityId: existing._id.toString(),
        },
      });
    }

    res.json({
      success: true,
      message: `Job assigned to ${employee.name}`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const createJobFromMapping = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = jobFromMappingSchema.parse(req.body);
    const jobType = validated.jobType || 'Client Work';
    const uniqueEmpIds = Array.from(new Set(validated.employeeIds));

    const [employees, allJobs] = await Promise.all([
      Employee.find({ organizationId, _id: { $in: uniqueEmpIds } }),
      JobMaster.find({ organizationId }).select('jobCode'),
    ]);

    if (employees.length !== uniqueEmpIds.length) {
      res.status(400).json({ success: false, message: 'One or more selected employees not found' });
      return;
    }

    const year = new Date().getFullYear();
    const prefix = `JOB-${year}-`;
    let maxSeq = 0;
    for (const j of allJobs) {
      if (typeof j.jobCode === 'string' && j.jobCode.startsWith(prefix)) {
        const num = parseInt(j.jobCode.slice(prefix.length), 10);
        if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
      }
    }
    const jobCode = `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
    const isAssigned = Boolean(validated.isAssigned);

    let clientId: string | null = null;
    let companyName: string | null = null;
    let workIds: string[] = [];
    let clientWorkMappingId: string | null = null;
    let period: string | null = null;
    let jobTitle: string | null = validated.jobTitle?.trim() || null;
    let remarks: string | null = validated.remarks?.trim() || null;
    let contextLabel = '';

    if (jobType === 'Client Work') {
      if (!validated.clientWorkMappingId) {
        res.status(400).json({ success: false, message: 'Please select a Client Work Mapping' });
        return;
      }
      const mapping = await ClientWorkMapping.findOne({
        _id: validated.clientWorkMappingId,
        organizationId,
      });
      if (!mapping) {
        res.status(404).json({ success: false, message: 'Client Work Mapping not found' });
        return;
      }
      const mappedWorkIds = Array.isArray(mapping.workMasterIds)
        ? mapping.workMasterIds.map(String)
        : [];
      if (mappedWorkIds.length === 0) {
        res.status(400).json({ success: false, message: 'Selected mapping has no works' });
        return;
      }
      if (Array.isArray(validated.workMasterIds) && validated.workMasterIds.length > 0) {
        const mappedSet = new Set(mappedWorkIds);
        workIds = Array.from(new Set(validated.workMasterIds.map(String))).filter((id) =>
          mappedSet.has(id)
        );
        if (workIds.length === 0) {
          res.status(400).json({
            success: false,
            message: 'Selected work(s) do not belong to this Client Work Mapping',
          });
          return;
        }
      } else {
        workIds = mappedWorkIds;
      }
      const client = await Client.findOne({ _id: mapping.clientId, organizationId });
      if (!client) {
        res.status(404).json({ success: false, message: 'Client not found' });
        return;
      }
      clientId = client._id;
      companyName = mapping.companyName || client.businessName || client.name;
      clientWorkMappingId = mapping._id;
      period = mapping.period || null;
      remarks = remarks || mapping.notes || null;
      contextLabel = companyName || 'Client';

      // Prevent creating duplicate active jobs for the same client + work(s)
      const existingOpenJobs = await JobMaster.find({
        organizationId,
        clientId: client._id,
        status: { $ne: 'Completed' },
      });

      const activeWorkToJobCode = new Map<string, string>();
      for (const existingJob of existingOpenJobs as any[]) {
        const existingWorkIds: string[] = [];
        if (Array.isArray(existingJob.workMasterIds) && existingJob.workMasterIds.length > 0) {
          existingWorkIds.push(...existingJob.workMasterIds.map(String));
        } else if (existingJob.workMasterId) {
          existingWorkIds.push(String(existingJob.workMasterId));
        }
        for (const wid of existingWorkIds) {
          if (!activeWorkToJobCode.has(wid)) {
            activeWorkToJobCode.set(wid, existingJob.jobCode || 'Existing Job');
          }
        }
      }

      const duplicateWorkIds = workIds.filter((wid) => activeWorkToJobCode.has(wid));
      if (duplicateWorkIds.length > 0) {
        const dupWorks = await WorkMaster.find({
          organizationId,
          _id: { $in: duplicateWorkIds },
        }).select('workName');
        const dupNameById = new Map<string, string>(
          (dupWorks as any[]).map((w) => [String(w._id || w.id), w.workName || 'Work'])
        );
        const dupSummary = duplicateWorkIds
          .map((wid) => `${dupNameById.get(wid) || 'Work'} (${activeWorkToJobCode.get(wid)})`)
          .join(', ');
        res.status(409).json({
          success: false,
          message: `Job already exists for ${companyName}: ${dupSummary}. Complete or delete the existing job before creating it again.`,
        });
        return;
      }
    } else {
      if (!jobTitle || jobTitle.length < 2) {
        res.status(400).json({
          success: false,
          message: `Please enter a Job Title for ${jobType} work`,
        });
        return;
      }
      companyName =
        jobType === 'Internal'
          ? 'Internal Firm'
          : validated.companyName?.trim() || 'Others';
      contextLabel = `${jobType}: ${jobTitle}`;

      // Prevent creating duplicate active Internal / Others job with the exact same title & party
      const existingNonClientJobs = await JobMaster.find({
        organizationId,
        jobType,
        status: { $ne: 'Completed' },
      });
      const normalizedTitle = jobTitle.toLowerCase();
      const normalizedCompany = (companyName || '').toLowerCase();
      const duplicateJob = (existingNonClientJobs as any[]).find(
        (j) =>
          (j.jobTitle || '').trim().toLowerCase() === normalizedTitle &&
          (jobType !== 'Others' || (j.companyName || '').trim().toLowerCase() === normalizedCompany)
      );
      if (duplicateJob) {
        res.status(409).json({
          success: false,
          message: `${jobType} job "${jobTitle}" already exists (${duplicateJob.jobCode}). Complete or delete it before creating it again.`,
        });
        return;
      }
    }

    const job = await JobMaster.create({
      organizationId,
      jobCode,
      jobType,
      jobTitle,
      clientId,
      companyName,
      workMasterId: workIds[0] || null,
      workMasterIds: workIds,
      clientWorkMappingId,
      employeeId: isAssigned ? uniqueEmpIds[0] : null,
      employeeIds: isAssigned ? uniqueEmpIds : [],
      selectedEmployeeIds: uniqueEmpIds,
      period,
      assignedBy: req.user!.userId,
      assignedAt: new Date(),
      dueDate: validated.dueDate ? new Date(validated.dueDate) : null,
      priority: validated.priority || 'Medium',
      status: isAssigned ? 'Assigned' : 'Unassigned',
      remarks,
      isWorkPushed: false,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Created ${jobType} Job ${jobCode} (${contextLabel}) - ${isAssigned ? 'Assigned' : 'Unassigned'}`,
      entityType: 'JobMaster',
      entityId: job._id.toString(),
      icon: 'briefcase',
      color: isAssigned ? 'blue' : 'amber',
    });

    if (isAssigned) {
      const validWorkSet = new Set(workIds.map(String));
      const workMapInput = validated.employeeWorkAssignments || {};
      for (let i = 0; i < uniqueEmpIds.length; i += 1) {
        const eid = uniqueEmpIds[i];
        const rawForEmp = Array.isArray(workMapInput[eid]) ? workMapInput[eid].map(String) : [];
        const filteredForEmp = rawForEmp.filter((wid) => validWorkSet.has(wid));
        await upsertJobAssignment(organizationId, job._id.toString(), eid, {
          assignedBy: req.user!.userId,
          assignmentType: i === 0 ? 'Primary' : 'Co-Assigned',
          resetAcceptance: true,
          assignedWorkIds: filteredForEmp.length > 0 ? filteredForEmp : workIds.length > 0 ? workIds : null,
        });
      }
      for (const emp of employees) {
        if (emp.userId) {
          await Notification.create({
            organizationId,
            userId: emp.userId,
            type: 'info',
            title: `New ${jobType} Job Assigned`,
            message: `Job ${jobCode} (${contextLabel}) has been assigned to you.`,
            relatedEntity: { entityType: 'job', entityId: job._id.toString() },
          });
        }
      }
    }

    res.status(201).json({
      success: true,
      message: isAssigned
        ? `${jobType} Job ${jobCode} created and assigned to ${employees.length} employee(s)!`
        : `${jobType} Job ${jobCode} saved as Unassigned.`,
      data: job,
    });
  } catch (error) {
    next(error);
  }
};

export const toggleJobAssignStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const assign = Boolean(req.body?.isAssigned);

    const existing = await JobMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const hasExplicitEmployeeIds = Array.isArray(req.body?.employeeIds);
    const requestedEmpIds: string[] = hasExplicitEmployeeIds
      ? Array.from(new Set(req.body.employeeIds.map(String).filter(Boolean)))
      : [];

    const existingAssignedIds: string[] =
      Array.isArray(existing.employeeIds) && existing.employeeIds.length > 0
        ? existing.employeeIds.map(String)
        : existing.employeeId
        ? [String(existing.employeeId)]
        : [];

    const existingAssignments = await JobEmployeeAssignment.find({
      organizationId,
      jobId: existing._id,
    });
    const assignmentByEmpId = new Map<string, any>(
      existingAssignments.map((a: any) => [String(a.employeeId?._id || a.employeeId), a])
    );
    const rejectedEmpIds = new Set<string>(
      existingAssignments
        .filter((a: any) => a.acceptanceStatus === 'Rejected')
        .map((a: any) => String(a.employeeId?._id || a.employeeId))
    );

    // Block re-assigning any employee who previously rejected this job
    if (hasExplicitEmployeeIds) {
      const attemptedRejectedIds = requestedEmpIds.filter((eid) => rejectedEmpIds.has(eid));
      if (attemptedRejectedIds.length > 0) {
        const rejEmps = await Employee.find({
          organizationId,
          _id: { $in: attemptedRejectedIds },
        }).select('name');
        const names = rejEmps.map((e: any) => e.name).join(', ') || 'this employee';
        res.status(400).json({
          success: false,
          message: `Cannot re-assign this job to ${names} because they already rejected it.`,
        });
        return;
      }
    }

    // Always preserve the full pool of selected employees on this job so unassigned employees are never lost
    const selectedPoolIds: string[] = Array.from(
      new Set([
        ...(Array.isArray(existing.selectedEmployeeIds) ? existing.selectedEmployeeIds.map(String) : []),
        ...existingAssignedIds,
        ...requestedEmpIds,
      ])
    );

    const eligiblePoolIds = selectedPoolIds.filter((eid) => !rejectedEmpIds.has(eid));

    if (!hasExplicitEmployeeIds && assign && eligiblePoolIds.length === 0) {
      res.status(400).json({
        success: false,
        message: 'All selected employees have rejected this job. Please assign a different employee.',
      });
      return;
    }

    const nextAssignedIds: string[] = hasExplicitEmployeeIds
      ? requestedEmpIds
      : assign
      ? eligiblePoolIds
      : [];

    // Guardrail: prevent silently unassigning employees who have already accepted or started work
    const nextAssignedSetCheck = new Set(nextAssignedIds);
    const removedActiveIds = existingAssignedIds.filter((prevId) => !nextAssignedSetCheck.has(prevId));
    if (removedActiveIds.length > 0) {
      const protectedIds = removedActiveIds.filter((prevId) => {
        const rec = assignmentByEmpId.get(prevId);
        if (!rec || rec.isActive === false) return false;
        return (
          rec.acceptanceStatus === 'Accepted' ||
          ['In Progress', 'Submitted', 'Completed'].includes(rec.workStatus || '')
        );
      });
      if (protectedIds.length > 0) {
        const protectedEmps = await Employee.find({
          organizationId,
          _id: { $in: protectedIds },
        }).select('name');
        const names = protectedEmps.map((e: any) => e.name).join(', ') || 'this employee';
        res.status(400).json({
          success: false,
          message: `Cannot directly unassign ${names} because they have already accepted or started work on this job. Use Transfer or Revoke Access with a reason instead.`,
        });
        return;
      }
    }

    const nextIsAssigned = nextAssignedIds.length > 0;
    const nextJobStatus = nextIsAssigned
      ? existing.status === 'Unassigned'
        ? 'Assigned'
        : existing.status
      : 'Unassigned';

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        status: nextJobStatus,
        employeeId: nextIsAssigned ? nextAssignedIds[0] : null,
        employeeIds: nextAssignedIds,
        selectedEmployeeIds: selectedPoolIds,
        assignedAt: nextIsAssigned ? new Date() : existing.assignedAt,
      },
      { new: true }
    );

    // Sync JobEmployeeAssignment rows with newly assigned / unassigned employees
    const nextAssignedSet = new Set(nextAssignedIds);
    for (const prevId of existingAssignedIds) {
      if (!nextAssignedSet.has(prevId)) {
        const prevRec = assignmentByEmpId.get(prevId);
        await JobEmployeeAssignment.updateMany(
          { organizationId, jobId: existing._id, employeeId: prevId, isActive: true },
          {
            isActive: false,
            removedAt: new Date(),
            removedReason:
              prevRec?.acceptanceStatus === 'Rejected'
                ? prevRec.rejectionReason
                  ? `Rejected: ${prevRec.rejectionReason}`
                  : 'Rejected by employee'
                : 'Unassigned by Admin',
          }
        );
      }
    }
    const jobWorkIds: string[] =
      Array.isArray(existing.workMasterIds) && existing.workMasterIds.length > 0
        ? existing.workMasterIds.map(String)
        : existing.workMasterId
        ? [String(existing.workMasterId)]
        : [];
    const jobWorkSet = new Set(jobWorkIds);
    const workAssignmentsInput: Record<string, string[]> =
      req.body?.employeeWorkAssignments && typeof req.body.employeeWorkAssignments === 'object'
        ? req.body.employeeWorkAssignments
        : {};

    for (let i = 0; i < nextAssignedIds.length; i += 1) {
      const eid = nextAssignedIds[i];
      const existingRec = assignmentByEmpId.get(eid);
      if (existingRec?.isActive && existingRec.assignmentType === 'Doc Only') {
        // Keep existing Documents-Only members untouched when work team changes
        continue;
      }
      const hasCustomWorks = Array.isArray(workAssignmentsInput[eid]);
      const filteredCustomWorks = hasCustomWorks
        ? Array.from(new Set(workAssignmentsInput[eid].map(String))).filter((wid) =>
            jobWorkSet.has(wid)
          )
        : undefined;
      await upsertJobAssignment(organizationId, existing._id.toString(), eid, {
        assignedBy: req.user!.userId,
        assignmentType: i === 0 ? 'Primary' : 'Co-Assigned',
        resetAcceptance: !existingAssignedIds.includes(eid),
        ...(filteredCustomWorks !== undefined
          ? { assignedWorkIds: filteredCustomWorks.length > 0 ? filteredCustomWorks : jobWorkIds }
          : {}),
      });
    }

    if (nextIsAssigned) {
      const previouslyAssigned = new Set(existingAssignedIds);
      const newlyAssignedIds = nextAssignedIds.filter((eid) => !previouslyAssigned.has(eid));
      const notifyIds = newlyAssignedIds.length > 0 ? newlyAssignedIds : nextAssignedIds;
      const employees = await Employee.find({ organizationId, _id: { $in: notifyIds } });
      for (const emp of employees) {
        if (emp.userId) {
          await Notification.create({
            organizationId,
            userId: emp.userId,
            type: 'info',
            title: 'Job Assigned to You',
            message: `Job ${existing.jobCode} has been assigned to you.`,
            relatedEntity: { entityType: 'job', entityId: existing._id.toString() },
          });
        }
      }
    }

    res.json({
      success: true,
      message: nextIsAssigned
        ? `Job ${existing.jobCode} sent to ${nextAssignedIds.length} of ${selectedPoolIds.length} employee(s) - awaiting acceptance.`
        : `Job ${existing.jobCode} set to Unassigned (all ${selectedPoolIds.length} selected employee(s) kept for later assignment).`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const deleted = await JobMaster.findOneAndDelete({ _id: id, organizationId });
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    await Promise.all([
      JobSwitchLog.deleteMany({ organizationId, jobId: id }),
      JobEmployeeAssignment.deleteMany({ organizationId, jobId: id }),
      JobDailyLog.deleteMany({ organizationId, jobId: id }),
    ]);

    res.json({
      success: true,
      message: 'Job deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// EMPLOYEE PORTAL & DAILY WORK LOGS & ADMIN TEAM ACTIVITY HUB
// ============================================================================

export const getMyJobs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const employeeId = req.user!.employeeId;

    if (!employeeId) {
      res.json({
        success: true,
        data: {
          employee: null,
          jobs: [],
          todayKey: getTodayDateKey(),
          summary: {
            total: 0,
            pendingAcceptance: 0,
            acceptedActive: 0,
            rejected: 0,
            loggedToday: 0,
            didNotStartToday: 0,
            submitted: 0,
            completed: 0,
          },
        },
      });
      return;
    }

    const [employee, allJobs, activeAssignments] = await Promise.all([
      Employee.findOne({ _id: employeeId, organizationId }),
      JobMaster.find({ organizationId, status: { $ne: 'Unassigned' } })
        .populate('clientId', 'name businessName clientCode pan mobile email tagId')
        .populate('workMasterId', 'workName category timeline defaultPriority defaultDocuments defaultDocumentFiles taxId')
        .populate('clientWorkMappingId', 'mappingCode workGivenDate requestedDocuments documentRequestSentAt notes')
        .populate('employeeId', 'name employeeCode designation email mobile department')
        .populate('assignedBy', 'name email')
        .populate('submittedBy', 'name email')
        .populate('reviewedBy', 'name email')
        .sort({ assignedAt: -1 }),
      JobEmployeeAssignment.find({
        organizationId,
        employeeId,
      }),
    ]);

    const assignmentByJobId = new Map<string, any>(
      activeAssignments.map((a: any) => [String(a.jobId), a])
    );

    // Filter to jobs where this employee is actively assigned (must be in job's assigned list AND active assignment)
    const myRawJobs = allJobs.filter((job: any) => {
      const primaryId = job.employeeId?._id || job.employeeId;
      const inAssignedList =
        (Array.isArray(job.employeeIds) && job.employeeIds.map(String).includes(String(employeeId))) ||
        (primaryId && String(primaryId) === String(employeeId));
      if (!inAssignedList) return false;
      const assignRec = assignmentByJobId.get(String(job._id));
      if (assignRec) {
        return assignRec.isActive === true;
      }
      return true;
    });

    const enrichedJobs = await attachSwitchHistory(organizationId, myRawJobs);
    const todayKey = getTodayDateKey();

    const myJobs = enrichedJobs.map((job: any) => {
      const myAssignment =
        (job.employeeAssignments || []).find(
          (a: any) => String(a.employeeId?._id || a.employeeId) === String(employeeId)
        ) || null;
      const myLogs = (job.dailyLogs || []).filter(
        (dl: any) => String(dl.employeeId?._id || dl.employeeId) === String(employeeId)
      );
      const myTodayLog = myLogs.find((dl: any) => dl.logDate === todayKey) || null;

      return {
        ...job,
        myAssignment,
        myTodayLog,
        myRecentLogs: myLogs.slice(0, 14),
      };
    });

    const summary = {
      total: myJobs.length,
      pendingAcceptance: myJobs.filter(
        (j: any) => j.myAssignment?.acceptanceStatus === 'Pending' && j.status !== 'Completed'
      ).length,
      acceptedActive: myJobs.filter(
        (j: any) =>
          j.myAssignment?.acceptanceStatus === 'Accepted' &&
          !['Completed', 'Submitted for Review'].includes(j.status)
      ).length,
      rejected: myJobs.filter((j: any) => j.myAssignment?.acceptanceStatus === 'Rejected').length,
      loggedToday: myJobs.filter((j: any) => Boolean(j.myTodayLog)).length,
      didNotStartToday: myJobs.filter(
        (j: any) => j.myTodayLog?.workStatus === 'Did Not Start'
      ).length,
      submitted: myJobs.filter((j: any) => j.status === 'Submitted for Review').length,
      completed: myJobs.filter((j: any) => j.status === 'Completed').length,
    };

    res.json({
      success: true,
      data: {
        employee,
        jobs: myJobs,
        todayKey,
        summary,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const respondToJobAssignment = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const employeeId = req.user!.employeeId;
    const validated = jobRespondSchema.parse(req.body);

    if (!employeeId) {
      res.status(403).json({
        success: false,
        message: 'Your user account is not linked to an Employee profile. Please contact Admin.',
      });
      return;
    }

    if (validated.action === 'reject' && (!validated.reason || validated.reason.trim().length < 3)) {
      res.status(400).json({
        success: false,
        message: 'Please provide a reason for rejecting this job (at least 3 characters).',
      });
      return;
    }

    const job = await JobMaster.findOne({ _id: id, organizationId });
    if (!job) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const assignedIds: string[] =
      job.status === 'Unassigned'
        ? []
        : Array.isArray(job.employeeIds) && job.employeeIds.length > 0
        ? job.employeeIds.map(String)
        : job.employeeId
        ? [String(job.employeeId)]
        : [];

    if (!assignedIds.includes(String(employeeId))) {
      res.status(403).json({
        success: false,
        message: 'This job invitation is no longer active - it was transferred or unassigned.',
      });
      return;
    }

    let assignment = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: job._id,
      employeeId,
    });

    if (!assignment) {
      assignment = await upsertJobAssignment(organizationId, job._id.toString(), String(employeeId), {
        assignmentType: 'Primary',
        resetAcceptance: false,
      });
    }

    if (!assignment || !assignment.isActive) {
      res.status(403).json({
        success: false,
        message: 'This job invitation is no longer active - it was transferred or unassigned.',
      });
      return;
    }

    const now = new Date();
    const isAccept = validated.action === 'accept';

    const updatedAssignment = await JobEmployeeAssignment.findOneAndUpdate(
      { _id: assignment._id, organizationId },
      isAccept
        ? {
            acceptanceStatus: 'Accepted',
            acceptedAt: now,
            rejectedAt: null,
            rejectionReason: null,
            workStatus: 'Not Started',
          }
        : {
            acceptanceStatus: 'Rejected',
            rejectedAt: now,
            rejectionReason: validated.reason!.trim(),
            workStatus: 'Not Started',
          },
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: isAccept
        ? `${req.user!.name} accepted Job ${job.jobCode}`
        : `${req.user!.name} rejected Job ${job.jobCode} (Reason: ${validated.reason!.trim()})`,
      entityType: 'JobMaster',
      entityId: job._id.toString(),
      icon: isAccept ? 'check-circle' : 'x-circle',
      color: isAccept ? 'green' : 'red',
    });

    await notifyAdmins(
      organizationId,
      isAccept ? `Job Accepted: ${job.jobCode}` : `Job Rejected: ${job.jobCode}`,
      isAccept
        ? `${req.user!.name} has accepted Job ${job.jobCode}.`
        : `${req.user!.name} rejected Job ${job.jobCode}. Reason: ${validated.reason!.trim()}`,
      { entityType: 'job', entityId: job._id.toString() },
      req.user!.userId
    );

    res.json({
      success: true,
      message: isAccept
        ? `Job ${job.jobCode} accepted! You can now log daily work progress.`
        : `Job ${job.jobCode} rejected. Admin has been notified.`,
      data: updatedAssignment,
    });
  } catch (error) {
    next(error);
  }
};

export const createJobDailyLog = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const employeeId = req.user!.employeeId;
    const validated = jobDailyLogSchema.parse(req.body);

    if (!employeeId) {
      res.status(403).json({
        success: false,
        message: 'Your user account is not linked to an Employee profile. Please contact Admin.',
      });
      return;
    }

    const job = await JobMaster.findOne({ _id: id, organizationId });
    if (!job) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    const assignment = await JobEmployeeAssignment.findOne({
      organizationId,
      jobId: job._id,
      employeeId,
      isActive: true,
    });

    if (!assignment) {
      res.status(403).json({
        success: false,
        message: 'You are no longer actively assigned to this job and cannot log work on it.',
      });
      return;
    }

    if (assignment.assignmentType === 'Doc Only') {
      res.status(403).json({
        success: false,
        message: 'You are assigned to this job for Documents Only (add/modify docs). Daily work logs are restricted to work assignees.',
      });
      return;
    }

    if (assignment.acceptanceStatus !== 'Accepted') {
      res.status(400).json({
        success: false,
        message: 'Please accept this job before logging daily work updates.',
      });
      return;
    }

    if (
      assignment.workStatus === 'Submitted' ||
      assignment.workStatus === 'Completed' ||
      job.status === 'Submitted for Review' ||
      job.status === 'Completed'
    ) {
      res.status(403).json({
        success: false,
        message: 'Your work on this job is already submitted and locked. Daily logs are frozen unless Admin reopens it.',
      });
      return;
    }

    const logDate = validated.logDate || getTodayDateKey();
    const summaryText =
      validated.summary?.trim() ||
      (validated.workStatus === 'Did Not Start'
        ? 'Did not start work on this job today.'
        : validated.workStatus === 'Completed'
        ? 'Work completed and ready for CA review.'
        : '');

    if (validated.workStatus === 'Worked' && summaryText.length < 2) {
      res.status(400).json({
        success: false,
        message: 'Please briefly describe what you worked on today.',
      });
      return;
    }

    // Upsert one clean daily log entry per employee per job per date
    const existingLog = await JobDailyLog.findOne({
      organizationId,
      jobId: job._id,
      employeeId,
      logDate,
    });

    let savedLog: any;
    if (existingLog) {
      savedLog = await JobDailyLog.findOneAndUpdate(
        { _id: existingLog._id, organizationId },
        {
          workStatus: validated.workStatus,
          summary: summaryText,
          hoursSpent: validated.hoursSpent ?? null,
          userId: req.user!.userId,
        },
        { new: true }
      );
    } else {
      savedLog = await JobDailyLog.create({
        organizationId,
        jobId: job._id,
        employeeId,
        userId: req.user!.userId,
        logDate,
        workStatus: validated.workStatus,
        summary: summaryText,
        hoursSpent: validated.hoursSpent ?? null,
      });
    }

    const nextAssignWorkStatus =
      validated.workStatus === 'Worked'
        ? 'In Progress'
        : validated.workStatus === 'Did Not Start'
        ? 'Not Started'
        : validated.workStatus === 'Blocked'
        ? 'Paused'
        : 'Submitted';

    await JobEmployeeAssignment.findOneAndUpdate(
      { _id: assignment._id, organizationId },
      { workStatus: nextAssignWorkStatus }
    );

    // Move job from Assigned -> In Progress once an employee actively logs work
    if (validated.workStatus === 'Worked' && job.status === 'Assigned') {
      await JobMaster.findOneAndUpdate(
        { _id: job._id, organizationId },
        { status: 'In Progress' }
      );
    }

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action:
        validated.workStatus === 'Did Not Start'
          ? `${req.user!.name} marked "Didn't start work" on Job ${job.jobCode} (${logDate})${summaryText ? `: ${summaryText}` : ''}`
          : `${req.user!.name} logged daily update [${validated.workStatus}] on Job ${job.jobCode} (${logDate}): ${summaryText}`,
      entityType: 'JobMaster',
      entityId: job._id.toString(),
      icon: validated.workStatus === 'Did Not Start' ? 'clock' : 'clipboard',
      color:
        validated.workStatus === 'Did Not Start'
          ? 'amber'
          : validated.workStatus === 'Blocked'
          ? 'red'
          : 'blue',
    });

    if (validated.workStatus === 'Did Not Start' || validated.workStatus === 'Blocked') {
      await notifyAdmins(
        organizationId,
        validated.workStatus === 'Did Not Start'
          ? `Didn't Start Work: ${job.jobCode}`
          : `Job Blocked: ${job.jobCode}`,
        `${req.user!.name} reported "${validated.workStatus}" on Job ${job.jobCode} (${logDate}). ${summaryText}`,
        { entityType: 'job', entityId: job._id.toString() },
        req.user!.userId
      );
    }

    res.status(existingLog ? 200 : 201).json({
      success: true,
      message:
        validated.workStatus === 'Did Not Start'
          ? `Marked "Didn't start work" for ${logDate}. Admin has been updated.`
          : `Daily work log saved for ${logDate}.`,
      data: savedLog,
    });
  } catch (error) {
    next(error);
  }
};

export const getJobDailyLogs = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const logs = await JobDailyLog.find({ organizationId, jobId: id })
      .populate('employeeId', 'name employeeCode designation')
      .populate('userId', 'name email role')
      .sort({ logDate: -1, updatedAt: -1 });

    res.json({
      success: true,
      data: logs,
    });
  } catch (error) {
    next(error);
  }
};

export const getTeamActivityOverview = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const dateParam = typeof req.query.date === 'string' && req.query.date ? req.query.date : getTodayDateKey();
    const employeeFilter =
      typeof req.query.employeeId === 'string' && req.query.employeeId !== 'All'
        ? req.query.employeeId
        : null;

    const [allJobs, allSwitchLogs, allDailyLogs, employees] = await Promise.all([
      JobMaster.find({ organizationId, status: { $ne: 'Unassigned' } })
        .populate('clientId', 'name businessName clientCode pan')
        .populate('workMasterId', 'workName category')
        .populate('employeeId', 'name employeeCode designation email department')
        .sort({ assignedAt: -1 }),
      JobSwitchLog.find({ organizationId })
        .populate('fromEmployeeId', 'name employeeCode designation')
        .populate('toEmployeeId', 'name employeeCode designation')
        .populate('switchedBy', 'name email role')
        .sort({ switchedAt: -1 })
        .limit(100),
      JobDailyLog.find(
        dateParam === 'all' ? { organizationId } : { organizationId, logDate: dateParam }
      )
        .populate('employeeId', 'name employeeCode designation department')
        .sort({ logDate: -1, updatedAt: -1 })
        .limit(300),
      Employee.find({ organizationId, status: 'active' }).select(
        'name employeeCode designation department email userId'
      ),
    ]);

    const enrichedJobs = await attachSwitchHistory(organizationId, allJobs);
    const jobById = new Map<string, any>(enrichedJobs.map((j: any) => [String(j._id), j]));

    // Build flattened active employee-job assignment tracker rows
    const trackerRows: any[] = [];
    for (const job of enrichedJobs) {
      const activeAssigns = (job.employeeAssignments || []).filter((a: any) => a.isActive !== false);
      for (const a of activeAssigns) {
        const empId = String(a.employeeId?._id || a.employeeId);
        if (employeeFilter && empId !== employeeFilter) continue;

        const selectedDateLog =
          dateParam === 'all'
            ? a.latestLog
            : (job.dailyLogs || []).find(
                (dl: any) =>
                  String(dl.employeeId?._id || dl.employeeId) === empId &&
                  dl.logDate === dateParam
              ) || null;

        trackerRows.push({
          assignmentId: a._id,
          jobId: job._id,
          jobCode: job.jobCode,
          jobType: job.jobType || 'Client Work',
          jobStatus: job.status,
          priority: job.priority || 'Medium',
          dueDate: job.dueDate,
          period: job.period,
          clientName: job.companyName || job.clientId?.businessName || job.clientId?.name || 'Client',
          workNames: (
            Array.isArray(a.assignedWorks) && a.assignedWorks.length > 0
              ? a.assignedWorks
              : job.works || []
          )
            .map((w: any) => w?.workName)
            .filter(Boolean),
          jobTitle: job.jobTitle,
          employee: a.employeeId,
          employeeId: empId,
          assignmentType: a.assignmentType || 'Primary',
          acceptanceStatus: a.acceptanceStatus || 'Pending',
          workStatus: a.workStatus || 'Not Started',
          assignedAt: a.assignedAt || job.assignedAt,
          acceptedAt: a.acceptedAt,
          rejectedAt: a.rejectedAt,
          rejectionReason: a.rejectionReason,
          submittedAt: a.submittedAt,
          submissionScope: a.submissionScope,
          submissionRemarks: a.submissionRemarks,
          selectedDateLog,
          todayLog: a.todayLog,
          latestLog: a.latestLog,
          transfersCount: Array.isArray(job.switchHistory) ? job.switchHistory.length : 0,
          jobEmployees: job.employees || [],
          jobEmployeeAssignments: job.employeeAssignments || [],
        });
      }
    }

    const enrichedDailyLogs = allDailyLogs
      .filter((dl: any) => {
        if (!employeeFilter) return true;
        return String(dl.employeeId?._id || dl.employeeId) === employeeFilter;
      })
      .map((dl: any) => {
        const job = jobById.get(String(dl.jobId));
        return {
          ...dl,
          jobCode: job?.jobCode || '-',
          jobStatus: job?.status || '-',
          clientName: job?.companyName || job?.clientId?.businessName || job?.clientId?.name || 'Client',
          workNames: (job?.works || []).map((w: any) => w?.workName).filter(Boolean),
          jobTitle: job?.jobTitle,
        };
      });

    const enrichedTransfers = allSwitchLogs
      .filter((t: any) => {
        if (!employeeFilter) return true;
        const fromId = String(t.fromEmployeeId?._id || t.fromEmployeeId);
        const toId = String(t.toEmployeeId?._id || t.toEmployeeId);
        return fromId === employeeFilter || toId === employeeFilter;
      })
      .map((t: any) => {
        const job = jobById.get(String(t.jobId));
        return {
          ...t,
          jobCode: job?.jobCode || '-',
          clientName: job?.companyName || job?.clientId?.businessName || job?.clientId?.name || 'Client',
          workNames: (job?.works || []).map((w: any) => w?.workName).filter(Boolean),
        };
      });

    const openTrackerRows = trackerRows.filter((r) => r.jobStatus !== 'Completed');

    const kpis = {
      totalActiveAssignments: openTrackerRows.length,
      pendingAcceptance: openTrackerRows.filter((r) => r.acceptanceStatus === 'Pending').length,
      acceptedCount: openTrackerRows.filter((r) => r.acceptanceStatus === 'Accepted').length,
      rejectedCount: openTrackerRows.filter((r) => r.acceptanceStatus === 'Rejected').length,
      awaitingApproval: new Set(
        openTrackerRows.filter((r) => r.jobStatus === 'Submitted for Review').map((r) => r.jobId)
      ).size,
      workedToday: openTrackerRows.filter(
        (r) => r.selectedDateLog?.workStatus === 'Worked' || r.selectedDateLog?.workStatus === 'Completed'
      ).length,
      didNotStartToday: openTrackerRows.filter(
        (r) => r.selectedDateLog?.workStatus === 'Did Not Start'
      ).length,
      blockedToday: openTrackerRows.filter(
        (r) => r.selectedDateLog?.workStatus === 'Blocked'
      ).length,
      noUpdateToday: openTrackerRows.filter(
        (r) => r.acceptanceStatus === 'Accepted' && !r.selectedDateLog && r.workStatus !== 'Submitted'
      ).length,
      transfersCount: enrichedTransfers.length,
    };

    const actionNeeded = openTrackerRows.filter(
      (r) =>
        r.jobStatus === 'Submitted for Review' ||
        r.acceptanceStatus === 'Rejected' ||
        r.acceptanceStatus === 'Pending' ||
        r.selectedDateLog?.workStatus === 'Did Not Start' ||
        r.selectedDateLog?.workStatus === 'Blocked'
    );

    res.json({
      success: true,
      data: {
        date: dateParam,
        todayKey: getTodayDateKey(),
        kpis,
        assignments: trackerRows,
        dailyLogs: enrichedDailyLogs,
        transfers: enrichedTransfers,
        actionNeeded,
        employees,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getLiveTeamBoard = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const todayKey = getTodayDateKey();

    const [employees, openJobs, allOpenDocRequests] = await Promise.all([
      Employee.find({ organizationId, status: 'active' })
        .select('name employeeCode designation department groupName email mobile status')
        .sort({ name: 1 }),
      JobMaster.find({
        organizationId,
        status: { $nin: ['Completed', 'Unassigned'] },
      })
        .populate('clientId', 'name businessName clientCode email mobile')
        .populate('workMasterId', 'workName category')
        .populate('employeeId', 'name employeeCode designation email department')
        .sort({ dueDate: 1, assignedAt: -1 }),
      DocumentRequest.find({ organizationId, status: 'Open' }).sort({ createdAt: -1 }),
    ]);

    const enrichedJobs = await attachSwitchHistory(organizationId, openJobs);

    // Map active jobs per employee
    const jobsByEmployee = new Map<string, any[]>();
    const projectRows: any[] = [];

    for (const job of enrichedJobs) {
      const clientName =
        job.companyName || job.clientId?.businessName || job.clientId?.name || 'Client';
      const workNames = (job.works || []).map((w: any) => w?.workName).filter(Boolean);
      const blockingDocs = (job.blockingDocumentRequests || []).map((dr: any) => ({
        _id: dr._id,
        documentName: dr.documentName,
        emailStatus: dr.emailStatus,
        requestedByName: dr.requestedByName,
        createdAt: dr.createdAt,
      }));
      const activeAssigns = (job.employeeAssignments || []).filter(
        (a: any) => a.isActive !== false && a.acceptanceStatus !== 'Rejected'
      );

      const teamMembers: any[] = [];

      for (const a of activeAssigns) {
        const empId = String(a.employeeId?._id || a.employeeId);
        const empWorkNames = (
          Array.isArray(a.assignedWorks) && a.assignedWorks.length > 0
            ? a.assignedWorks
            : job.works || []
        )
          .map((w: any) => w?.workName)
          .filter(Boolean);

        const jobEntry = {
          jobId: String(job._id),
          jobCode: job.jobCode,
          jobTitle: job.jobTitle || null,
          clientId: job.clientId?._id ? String(job.clientId._id) : job.clientId || null,
          clientName,
          clientEmail: job.clientId?.email || null,
          workNames: empWorkNames.length > 0 ? empWorkNames : workNames,
          jobStatus: job.status,
          priority: job.priority || 'Medium',
          dueDate: job.dueDate || null,
          period: job.period || null,
          assignmentType: a.assignmentType || 'Primary',
          acceptanceStatus: a.acceptanceStatus || 'Pending',
          workStatus: a.workStatus || 'Not Started',
          todayLog: a.todayLog || null,
          latestLog: a.latestLog || null,
          blockingDocs,
          isBlocked:
            blockingDocs.length > 0 || a.todayLog?.workStatus === 'Blocked',
        };

        const list = jobsByEmployee.get(empId) || [];
        list.push(jobEntry);
        jobsByEmployee.set(empId, list);

        teamMembers.push({
          employeeId: empId,
          name: a.employeeId?.name || 'Employee',
          designation: a.employeeId?.designation || 'Team Member',
          acceptanceStatus: a.acceptanceStatus || 'Pending',
          workStatus: a.workStatus || 'Not Started',
          assignmentType: a.assignmentType || 'Primary',
          todayStatus: a.todayLog?.workStatus || null,
        });
      }

      projectRows.push({
        jobId: String(job._id),
        jobCode: job.jobCode,
        jobTitle: job.jobTitle || null,
        clientName,
        workNames,
        jobStatus: job.status,
        priority: job.priority || 'Medium',
        dueDate: job.dueDate || null,
        period: job.period || null,
        blockingDocs,
        isBlocked: blockingDocs.length > 0,
        teamMembers,
      });
    }

    const roster = employees.map((emp: any) => {
      const empId = String(emp._id);
      const empJobs = jobsByEmployee.get(empId) || [];
      const blockingJobs = empJobs.filter((j) => j.isBlocked);
      const acceptedOpenJobs = empJobs.filter(
        (j) =>
          j.acceptanceStatus === 'Accepted' &&
          j.workStatus !== 'Submitted' &&
          j.workStatus !== 'Completed' &&
          j.jobStatus !== 'Submitted for Review'
      );
      const submittedJobs = empJobs.filter(
        (j) => j.workStatus === 'Submitted' || j.jobStatus === 'Submitted for Review'
      );
      const pendingAcceptJobs = empJobs.filter((j) => j.acceptanceStatus === 'Pending');
      const hoursToday = empJobs.reduce((sum, j) => {
        const hrs = Number(j.todayLog?.hoursSpent || 0);
        return sum + (Number.isFinite(hrs) ? hrs : 0);
      }, 0);
      const workedToday = empJobs.some(
        (j) => j.todayLog?.workStatus === 'Worked' || j.todayLog?.workStatus === 'Completed'
      );
      const latestLog =
        empJobs
          .map((j) => j.todayLog || j.latestLog)
          .filter(Boolean)
          .sort(
            (a: any, b: any) =>
              new Date(b.updatedAt || b.createdAt).getTime() -
              new Date(a.updatedAt || a.createdAt).getTime()
          )[0] || null;

      let liveStatus: 'working' | 'free' | 'blocked' | 'pending' | 'in_review' = 'free';
      if (empJobs.length === 0) {
        liveStatus = 'free';
      } else if (blockingJobs.length > 0) {
        liveStatus = 'blocked';
      } else if (acceptedOpenJobs.length > 0) {
        liveStatus = 'working';
      } else if (submittedJobs.length > 0) {
        liveStatus = 'in_review';
      } else if (pendingAcceptJobs.length > 0) {
        liveStatus = 'pending';
      }

      const loadLevel: 'free' | 'balanced' | 'heavy' =
        empJobs.length === 0 ? 'free' : empJobs.length <= 3 ? 'balanced' : 'heavy';

      return {
        employeeId: empId,
        employeeCode: emp.employeeCode,
        name: emp.name,
        designation: emp.designation,
        department: emp.department,
        groupName: emp.groupName || null,
        email: emp.email,
        mobile: emp.mobile,
        liveStatus,
        loadLevel,
        workedToday,
        hoursToday: Math.round(hoursToday * 10) / 10,
        activeJobsCount: empJobs.length,
        blockingCount: blockingJobs.length,
        pendingAcceptCount: pendingAcceptJobs.length,
        submittedCount: submittedJobs.length,
        latestUpdate: latestLog
          ? {
              summary: latestLog.summary,
              workStatus: latestLog.workStatus,
              logDate: latestLog.logDate,
              hoursSpent: latestLog.hoursSpent ?? null,
            }
          : null,
        jobs: empJobs,
      };
    });

    const summary = {
      totalEmployees: roster.length,
      workingCount: roster.filter((r: any) => r.liveStatus === 'working').length,
      freeCount: roster.filter((r: any) => r.liveStatus === 'free').length,
      blockedCount: roster.filter((r: any) => r.liveStatus === 'blocked').length,
      pendingCount: roster.filter((r: any) => r.liveStatus === 'pending').length,
      inReviewCount: roster.filter((r: any) => r.liveStatus === 'in_review').length,
      activeProjectsCount: projectRows.length,
      blockedProjectsCount: projectRows.filter((p) => p.isBlocked).length,
      pendingDocApprovals: allOpenDocRequests.filter(
        (d: any) => d.emailStatus === 'Pending Admin Approval'
      ).length,
    };

    res.json({
      success: true,
      data: {
        todayKey,
        summary,
        roster,
        projects: projectRows,
      },
    });
  } catch (error) {
    next(error);
  }
};
