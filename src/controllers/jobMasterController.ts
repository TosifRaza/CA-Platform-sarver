import { Request, Response, NextFunction } from 'express';
import {
  JobMaster,
  JobSwitchLog,
  WorkAssignment,
  Client,
  WorkMaster,
  Employee,
} from '../models/prismaModels.js';
import { ActivityLog, Notification } from '../models/Operations.js';
import {
  jobMasterCreateSchema,
  jobSubmitCompletionSchema,
  jobReviewAcceptSchema,
  jobWorkPushSchema,
  jobSwitchEmployeeSchema,
  jobAssignEmployeeSchema,
} from '../validators/index.js';

const attachSwitchHistory = async (organizationId: string, jobs: any[]) => {
  if (jobs.length === 0) return [];
  const jobIds = jobs.map((j) => j._id);
  const logs = await JobSwitchLog.find({
    organizationId,
    jobId: { $in: jobIds },
  })
    .populate('fromEmployeeId', 'name employeeCode designation')
    .populate('toEmployeeId', 'name employeeCode designation')
    .populate('switchedBy', 'name email')
    .sort({ switchedAt: -1 });

  const logMap = new Map<string, any[]>();
  for (const log of logs) {
    const list = logMap.get(log.jobId) || [];
    list.push(log);
    logMap.set(log.jobId, list);
  }

  return jobs.map((job) => ({
    ...job,
    switchHistory: logMap.get(job._id) || [],
  }));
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
    if (employeeId && employeeId !== 'All') {
      query.employeeId = employeeId;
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

    const total = await JobMaster.countDocuments(query);
    const jobs = await JobMaster.find(query)
      .populate('clientId', 'name businessName clientCode pan tagId')
      .populate('workMasterId', 'workName category timeline defaultPriority')
      .populate('employeeId', 'name employeeCode designation email mobile')
      .populate('assignedBy', 'name email')
      .populate('submittedBy', 'name email')
      .populate('reviewedBy', 'name email')
      .populate('workPushedBy', 'name email')
      .sort({ assignedAt: -1 })
      .skip(skip)
      .limit(limitNum);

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
      .populate('clientId', 'name businessName clientCode pan tagId')
      .populate('workMasterId', 'workName category timeline defaultPriority')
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
      period: periodValue,
      assignedBy: req.user!.userId,
      assignedAt: validated.assignedAt ? new Date(validated.assignedAt) : new Date(),
      dueDate: validated.dueDate ? new Date(validated.dueDate) : null,
      priority: validated.priority || workMaster.defaultPriority || 'Medium',
      status: 'Assigned',
      remarks: validated.remarks || null,
      isWorkPushed: false,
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

    if (!existing.employeeId) {
      res.status(400).json({
        success: false,
        message: 'Please assign an employee to this job before starting it.',
      });
      return;
    }

    const now = new Date();
    const completedAt = validated.completedAt ? new Date(validated.completedAt) : now;
    const submittedAt = validated.submittedAt ? new Date(validated.submittedAt) : now;

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        status: 'Submitted for Review',
        completedAt,
        submittedAt,
        submittedBy: req.user!.userId,
        submissionRemarks: validated.submissionRemarks || null,
        isWorkPushed: false,
      },
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Job ${existing.jobCode} completion submitted for CA/Admin review`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'send',
      color: 'amber',
    });

    res.json({
      success: true,
      message: 'Job completion submitted for Admin (CA) review',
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

    const now = new Date();
    const reviewedAt = validated.reviewedAt ? new Date(validated.reviewedAt) : now;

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

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Admin (CA) reviewed and accepted completion of Job ${existing.jobCode}`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'check-circle',
      color: 'green',
    });

    res.json({
      success: true,
      message: 'Job completion reviewed and accepted',
      data: updated,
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

    if (existing.employeeId === validated.toEmployeeId) {
      res.status(400).json({
        success: false,
        message: 'Please select a different employee to switch the job to.',
      });
      return;
    }

    const [fromEmployee, toEmployee] = await Promise.all([
      Employee.findOne({ _id: existing.employeeId, organizationId }),
      Employee.findOne({ _id: validated.toEmployeeId, organizationId }),
    ]);

    if (!toEmployee) {
      res.status(404).json({ success: false, message: 'Target employee not found' });
      return;
    }

    const switchedAt = validated.switchedAt ? new Date(validated.switchedAt) : new Date();

    const switchLog = await JobSwitchLog.create({
      organizationId,
      jobId: existing._id,
      fromEmployeeId: existing.employeeId,
      toEmployeeId: toEmployee._id,
      switchedBy: req.user!.userId,
      switchedAt,
      reason: validated.reason,
    });

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: toEmployee._id,
        isWorkPushed: false,
        workPushReason: null,
        status: existing.status === 'Paused' ? 'Assigned' : existing.status,
      },
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Switched Job ${existing.jobCode} from ${fromEmployee?.name || 'Previous Employee'} to ${toEmployee.name} (Reason: ${validated.reason})`,
      entityType: 'JobMaster',
      entityId: existing._id.toString(),
      icon: 'repeat',
      color: 'purple',
    });

    if (toEmployee.userId) {
      await Notification.create({
        organizationId,
        userId: toEmployee.userId,
        type: 'info',
        title: 'Job Switched to You',
        message: `Job ${existing.jobCode} has been reassigned to you. Reason: ${validated.reason}`,
        relatedEntity: {
          entityType: 'job',
          entityId: existing._id.toString(),
        },
      });
    }

    res.json({
      success: true,
      message: `Job switched to ${toEmployee.name}`,
      data: {
        job: updated,
        switchLog,
      },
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

    const updated = await JobMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        employeeId: employee._id,
        assignedBy: req.user!.userId,
        assignedAt: new Date(),
        dueDate: validated.dueDate ? new Date(validated.dueDate) : existing.dueDate,
        priority: validated.priority || existing.priority || 'Medium',
        remarks: validated.remarks !== undefined ? validated.remarks : existing.remarks,
        status: existing.status === 'Unassigned' ? 'Assigned' : existing.status,
      },
      { new: true }
    );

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

export const deleteJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const deleted = await JobMaster.findOneAndDelete({ _id: id, organizationId });
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Job not found' });
      return;
    }

    await JobSwitchLog.deleteMany({ organizationId, jobId: id });

    res.json({
      success: true,
      message: 'Job deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};
