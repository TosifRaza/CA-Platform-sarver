import { Request, Response, NextFunction } from 'express';
import {
  ClientWorkMapping,
  Client,
  WorkMaster,
  JobMaster,
} from '../models/prismaModels.js';
import { ActivityLog } from '../models/Operations.js';
import { buildClientWorkMappingDeleteBlocker } from '../utils/deleteDependencyHelper.js';
import { clientWorkMappingSchema } from '../validators/index.js';

const generateNextCode = (items: Array<{ [key: string]: any }>, field: string, prefix: string) => {
  let maxSeq = 0;
  for (const item of items) {
    const val = item[field];
    if (typeof val === 'string' && val.startsWith(prefix)) {
      const num = parseInt(val.slice(prefix.length), 10);
      if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
    }
  }
  return maxSeq;
};

const getJobWorkIds = (job: any): string[] => {
  if (Array.isArray(job?.workMasterIds) && job.workMasterIds.length > 0) {
    return job.workMasterIds.map(String);
  }
  if (job?.workMasterId) {
    const single =
      typeof job.workMasterId === 'object'
        ? job.workMasterId._id || job.workMasterId.id
        : job.workMasterId;
    if (single) return [String(single)];
  }
  return [];
};

/**
 * Returns a map of workMasterId -> blocking reference (mappingCode or jobCode)
 * for works that are currently ACTIVE (locked = 1) for a client.
 * A mapped work automatically unlocks (0) once all jobs for that mapping + work are Completed.
 */
const getActiveLockedWorkMap = async (
  organizationId: string,
  clientId: string,
  excludeMappingId?: string
): Promise<Map<string, string>> => {
  const [clientMappings, clientJobs] = await Promise.all([
    ClientWorkMapping.find({ organizationId, clientId }),
    JobMaster.find({ organizationId, clientId }),
  ]);

  const jobsByMapping = new Map<string, any[]>();
  for (const j of clientJobs as any[]) {
    const mid = j.clientWorkMappingId ? String(j.clientWorkMappingId) : '';
    if (mid) {
      const list = jobsByMapping.get(mid) || [];
      list.push(j);
      jobsByMapping.set(mid, list);
    }
  }

  const locked = new Map<string, string>();

  // 1. Check each existing mapping for this client
  for (const m of clientMappings as any[]) {
    const mId = String(m._id || m.id);
    if (excludeMappingId && mId === String(excludeMappingId)) continue;

    const mappedIds: string[] = Array.isArray(m.workMasterIds) ? m.workMasterIds.map(String) : [];
    const mappingJobs = jobsByMapping.get(mId) || [];

    for (const wid of mappedIds) {
      const jobsForWork = mappingJobs.filter((j) => getJobWorkIds(j).includes(wid));
      const isCompletedCycle =
        jobsForWork.length > 0 && jobsForWork.every((j) => j.status === 'Completed');

      // Locked (1) if no job yet OR any job for this work is not Completed
      if (!isCompletedCycle && !locked.has(wid)) {
        locked.set(wid, m.mappingCode || 'Existing Mapping');
      }
    }
  }

  // 2. Also lock if any non-Completed job exists directly for this client + work
  for (const j of clientJobs as any[]) {
    if (j.status === 'Completed') continue;
    for (const wid of getJobWorkIds(j)) {
      if (!locked.has(wid)) {
        locked.set(wid, j.jobCode || 'Active Job');
      }
    }
  }

  return locked;
};

const enrichMappings = async (organizationId: string, mappings: any[]) => {
  if (mappings.length === 0) return [];

  const allWorkIds = Array.from(
    new Set(
      mappings.flatMap((m) => (Array.isArray(m.workMasterIds) ? m.workMasterIds.map(String) : []))
    )
  );
  const mappingIds = mappings.map((m) => m._id);

  const [works, linkedJobs] = await Promise.all([
    allWorkIds.length > 0
      ? WorkMaster.find({ organizationId, _id: { $in: allWorkIds } }).populate(
          'taxId',
          'applicableFinancialYear filingPeriod taxName'
        )
      : Promise.resolve([]),
    JobMaster.find({ organizationId, clientWorkMappingId: { $in: mappingIds } })
      .populate('employeeId', 'name employeeCode')
      .populate('workMasterId', 'workName category taxId'),
  ]);

  const workMap = new Map<string, any>();
  for (const w of works) {
    workMap.set(String(w._id), w);
  }

  const jobMap = new Map<string, any[]>();
  for (const j of linkedJobs) {
    const key = String(j.clientWorkMappingId);
    const list = jobMap.get(key) || [];
    list.push(j);
    jobMap.set(key, list);
  }

  return mappings.map((m) => {
    const ids: string[] = Array.isArray(m.workMasterIds) ? m.workMasterIds.map(String) : [];
    const jobs = jobMap.get(String(m._id)) || [];
    const resolvedWorks =
      ids.length > 0
        ? ids.map((id) => workMap.get(id)).filter(Boolean)
        : jobs.map((j) => j.workMasterId).filter(Boolean);
    const activeWorkMasterIds: string[] = [];
    const completedWorkMasterIds: string[] = [];
    for (const wid of ids) {
      const jobsForWork = jobs.filter((j) => getJobWorkIds(j).includes(wid));
      const isCompletedCycle =
        jobsForWork.length > 0 && jobsForWork.every((j) => j.status === 'Completed');
      if (isCompletedCycle) {
        completedWorkMasterIds.push(wid);
      } else {
        activeWorkMasterIds.push(wid);
      }
    }
    return {
      ...m,
      works: resolvedWorks,
      jobs,
      jobsCount: jobs.length,
      activeWorkMasterIds,
      completedWorkMasterIds,
    };
  });
};

export const getClientWorkMappings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { status, clientId, search, page = '1', limit = '50' } = req.query;

    const query: any = { organizationId };
    if (status && status !== 'All') {
      query.status = status;
    }
    if (clientId && clientId !== 'All') {
      query.clientId = clientId;
    }
    if (search) {
      query.$or = [
        { mappingCode: { $regex: search, $options: 'i' } },
        { companyName: { $regex: search, $options: 'i' } },
        { period: { $regex: search, $options: 'i' } },
        { notes: { $regex: search, $options: 'i' } },
      ];
    }

    const pageNum = parseInt(page as string, 10) || 1;
    const limitNum = parseInt(limit as string, 10) || 50;
    const skip = (pageNum - 1) * limitNum;

    const total = await ClientWorkMapping.countDocuments(query);
    const mappings = await ClientWorkMapping.find(query)
      .populate('clientId', 'name businessName clientCode pan gstin mobile email businessType')
      .populate('financialYearId', 'yearName assessmentYear')
      .populate('createdBy', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    const enriched = await enrichMappings(organizationId, mappings);

    res.json({
      success: true,
      data: {
        mappings: enriched,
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

export const createClientWorkMapping = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = clientWorkMappingSchema.parse(req.body);
    const uniqueWorkIds = Array.from(new Set(validated.workMasterIds));

    const [client, works, existingMappings, activeLockedMap] = await Promise.all([
      Client.findOne({ _id: validated.clientId, organizationId }),
      WorkMaster.find({ organizationId, _id: { $in: uniqueWorkIds } }).populate(
        'taxId',
        'applicableFinancialYear'
      ),
      ClientWorkMapping.find({ organizationId }).select('mappingCode'),
      getActiveLockedWorkMap(organizationId, validated.clientId),
    ]);

    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }
    if (works.length !== uniqueWorkIds.length) {
      res.status(400).json({
        success: false,
        message: 'One or more selected Work Master items were not found',
      });
      return;
    }

    // Block only works that are still active (locked = 1); completed cycles unlock automatically (0)
    const workNameById = new Map<string, string>(
      (works as any[]).map((w) => [String(w._id || w.id), w.workName || 'Work'])
    );
    const duplicates: string[] = [];
    for (const wid of uniqueWorkIds) {
      const blockingRef = activeLockedMap.get(String(wid));
      if (blockingRef) {
        duplicates.push(`${workNameById.get(String(wid)) || 'Work'} (${blockingRef})`);
      }
    }
    if (duplicates.length > 0) {
      res.status(409).json({
        success: false,
        message: `Already actively mapped to this client: ${Array.from(new Set(duplicates)).join(', ')}. It will automatically unlock once its job is Completed.`,
      });
      return;
    }

    const workGivenDateObj = validated.workGivenDate ? new Date(validated.workGivenDate) : new Date();
    const validGivenDate = Number.isNaN(workGivenDateObj.getTime()) ? new Date() : workGivenDateObj;
    const actionYear = validGivenDate.getFullYear();
    const taxFy = (works as any[])
      .map((w) => w?.taxId?.applicableFinancialYear)
      .find(Boolean);
    const computedFy =
      validGivenDate.getMonth() >= 3
        ? `${actionYear}-${actionYear + 1}`
        : `${actionYear - 1}-${actionYear}`;
    const fyYear = String(taxFy || computedFy).replace(/^FY\s*/i, '').trim();
    const prefix = `MAP/${actionYear}/${fyYear}/`;
    const maxSeq = generateNextCode(existingMappings, 'mappingCode', prefix);
    const mappingCode = `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;

    const companyName =
      validated.companyName?.trim() || client.businessName || client.name;

    const mapping = await ClientWorkMapping.create({
      organizationId,
      mappingCode,
      clientId: client._id,
      companyName,
      workMasterIds: uniqueWorkIds,
      period: validated.period?.trim() || null,
      financialYearId: validated.financialYearId || null,
      workGivenDate: validGivenDate,
      notes: validated.notes?.trim() || null,
      status: 'Mapped',
      createdBy: req.user!.userId,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Created Client Work Mapping ${mappingCode} for ${client.name} (${companyName}) with ${uniqueWorkIds.length} work(s)`,
      entityType: 'ClientWorkMapping',
      entityId: mapping._id.toString(),
      icon: 'layers',
      color: 'blue',
    });

    const populated = await ClientWorkMapping.findOne({ _id: mapping._id, organizationId })
      .populate('clientId', 'name businessName clientCode pan gstin mobile email businessType')
      .populate('financialYearId', 'yearName assessmentYear')
      .populate('createdBy', 'name email');

    const [enriched] = await enrichMappings(organizationId, [populated]);

    res.status(201).json({
      success: true,
      message: 'Client Work Mapping saved successfully',
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

export const updateClientWorkMapping = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = clientWorkMappingSchema.parse(req.body);
    const uniqueWorkIds = Array.from(new Set(validated.workMasterIds));

    const existing = await ClientWorkMapping.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Client Work Mapping not found' });
      return;
    }

    const [client, works, activeLockedMap] = await Promise.all([
      Client.findOne({ _id: validated.clientId, organizationId }),
      WorkMaster.find({ organizationId, _id: { $in: uniqueWorkIds } }),
      getActiveLockedWorkMap(organizationId, validated.clientId, id),
    ]);

    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }
    if (works.length !== uniqueWorkIds.length) {
      res.status(400).json({
        success: false,
        message: 'One or more selected Work Master items were not found',
      });
      return;
    }

    const workNameById = new Map<string, string>(
      (works as any[]).map((w) => [String(w._id || w.id), w.workName || 'Work'])
    );
    const duplicates: string[] = [];
    for (const wid of uniqueWorkIds) {
      const blockingRef = activeLockedMap.get(String(wid));
      if (blockingRef) {
        duplicates.push(`${workNameById.get(String(wid)) || 'Work'} (${blockingRef})`);
      }
    }
    if (duplicates.length > 0) {
      res.status(409).json({
        success: false,
        message: `Already actively mapped to this client: ${Array.from(new Set(duplicates)).join(', ')}. It will automatically unlock once its job is Completed.`,
      });
      return;
    }

    const companyName =
      validated.companyName?.trim() || client.businessName || client.name;

    await ClientWorkMapping.findOneAndUpdate(
      { _id: id, organizationId },
      {
        clientId: client._id,
        companyName,
        workMasterIds: uniqueWorkIds,
        period: validated.period?.trim() || null,
        financialYearId: validated.financialYearId || null,
        workGivenDate: validated.workGivenDate ? new Date(validated.workGivenDate) : existing.workGivenDate,
        notes: validated.notes?.trim() || null,
      },
      { new: true }
    );

    const populated = await ClientWorkMapping.findOne({ _id: id, organizationId })
      .populate('clientId', 'name businessName clientCode pan gstin mobile email businessType')
      .populate('financialYearId', 'yearName assessmentYear')
      .populate('createdBy', 'name email');

    const [enriched] = await enrichMappings(organizationId, [populated]);

    res.json({
      success: true,
      message: 'Client Work Mapping updated successfully',
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteClientWorkMapping = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const existing = await ClientWorkMapping.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Client Work Mapping not found' });
      return;
    }

    const blocker = await buildClientWorkMappingDeleteBlocker(organizationId, existing);
    if (blocker) {
      res.status(409).json({
        success: false,
        message: blocker.message,
        deleteOrder: blocker.deleteOrder,
      });
      return;
    }

    await ClientWorkMapping.findOneAndDelete({ _id: id, organizationId });

    res.json({
      success: true,
      message: 'Client Work Mapping deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

export const convertMappingToJobs = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const mapping = await ClientWorkMapping.findOne({ _id: id, organizationId });
    if (!mapping) {
      res.status(404).json({ success: false, message: 'Client Work Mapping not found' });
      return;
    }

    const workIds: string[] = Array.isArray(mapping.workMasterIds)
      ? mapping.workMasterIds.map(String)
      : [];

    if (workIds.length === 0) {
      res.status(400).json({
        success: false,
        message: 'No works selected in this mapping',
      });
      return;
    }

    const [client, works, existingMappingJobs, allJobs] = await Promise.all([
      Client.findOne({ _id: mapping.clientId, organizationId }),
      WorkMaster.find({ organizationId, _id: { $in: workIds } }),
      JobMaster.find({ organizationId, clientWorkMappingId: mapping._id }),
      JobMaster.find({ organizationId }).select('jobCode'),
    ]);

    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }

    const existingWorkIds = new Set(existingMappingJobs.map((j: any) => String(j.workMasterId)));
    const worksToCreate = works.filter((w: any) => !existingWorkIds.has(String(w._id)));

    if (worksToCreate.length === 0) {
      res.status(409).json({
        success: false,
        message: 'Jobs have already been created for all works in this mapping.',
      });
      return;
    }

    const year = new Date().getFullYear();
    const prefix = `JOB-${year}-`;
    let maxSeq = generateNextCode(allJobs, 'jobCode', prefix);

    const createdJobs: any[] = [];
    for (const work of worksToCreate) {
      maxSeq += 1;
      const jobCode = `${prefix}${String(maxSeq).padStart(4, '0')}`;
      const job = await JobMaster.create({
        organizationId,
        jobCode,
        clientId: client._id,
        companyName: mapping.companyName || client.businessName || client.name,
        workMasterId: work._id,
        clientWorkMappingId: mapping._id,
        employeeId: null,
        period: mapping.period || null,
        assignedBy: req.user!.userId,
        assignedAt: new Date(),
        dueDate: null,
        priority: work.defaultPriority || 'Medium',
        status: 'Unassigned',
        remarks: mapping.notes || null,
        isWorkPushed: false,
      });
      createdJobs.push(job);
    }

    await ClientWorkMapping.findOneAndUpdate(
      { _id: id, organizationId },
      { status: 'Job Created' },
      { new: true }
    );

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Created ${createdJobs.length} unassigned job(s) from mapping ${mapping.mappingCode} for ${mapping.companyName || client.name}`,
      entityType: 'ClientWorkMapping',
      entityId: mapping._id.toString(),
      icon: 'briefcase',
      color: 'green',
    });

    res.status(201).json({
      success: true,
      message: `${createdJobs.length} job(s) created! Assign employees in Job Master.`,
      data: {
        createdCount: createdJobs.length,
        jobs: createdJobs,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const saveAndRequestDocuments = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const documents: string[] = Array.isArray(req.body?.documents)
      ? Array.from(new Set(req.body.documents.map((d: any) => String(d).trim()).filter(Boolean)))
      : [];
    const customMessage = typeof req.body?.customMessage === 'string' ? req.body.customMessage.trim() : '';

    if (documents.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Please select at least one document to request from the client.',
      });
      return;
    }

    const mapping = await ClientWorkMapping.findOne({ _id: id, organizationId });
    if (!mapping) {
      res.status(404).json({ success: false, message: 'Client Work Mapping not found' });
      return;
    }

    const client = await Client.findOne({ _id: mapping.clientId, organizationId });
    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }

    const sentAt = new Date();
    await ClientWorkMapping.findOneAndUpdate(
      { _id: id, organizationId },
      {
        requestedDocuments: documents,
        documentRequestSentAt: sentAt,
      },
      { new: true }
    );

    const emailPreview = {
      to: client.email || null,
      clientName: client.name,
      subject: `Documents Required for ${mapping.companyName || client.name} (${mapping.mappingCode})`,
      documents,
      customMessage,
      sentAt,
      status: 'queued_for_email_api',
    };

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Saved ${documents.length} required document(s) & prepared email request for ${client.name} (${mapping.mappingCode})`,
      entityType: 'ClientWorkMapping',
      entityId: mapping._id.toString(),
      icon: 'mail',
      color: 'blue',
    });

    res.json({
      success: true,
      message: client.email
        ? `Saved! Document request email prepared for ${client.email}.`
        : `Saved ${documents.length} document(s)! (Add client email in Client Master to send via Email API later.)`,
      data: {
        requestedDocuments: documents,
        documentRequestSentAt: sentAt,
        emailPreview,
      },
    });
  } catch (error) {
    next(error);
  }
};
