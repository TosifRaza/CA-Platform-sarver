import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { WorkAssignment } from '../models/WorkAssignment.js';
import { JobMaster, EmployeeCategory, EmployeeGroup } from '../models/prismaModels.js';
import { Client } from '../models/Client.js';
import { WorkMaster } from '../models/WorkMaster.js';
import { TaxMaster } from '../models/TaxMaster.js';
import { ActivityLog } from '../models/Operations.js';
import { employeeSchema } from '../validators/index.js';

export const getEmployees = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { department, status, search, page = '1', limit = '10' } = req.query;

    const query: any = { organizationId };

    if (department && department !== 'All') {
      query.department = department;
    }

    if (status && status !== 'All') {
      query.status = status;
    } else {
      query.status = { $ne: 'archived' };
    }

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { mobile: { $regex: search, $options: 'i' } },
        { designation: { $regex: search, $options: 'i' } },
        { employeeCode: { $regex: search, $options: 'i' } },
      ];
    }

    const pageNum = parseInt(page as string, 10) || 1;
    const limitNum = parseInt(limit as string, 10) || 10;
    const skip = (pageNum - 1) * limitNum;

    const total = await Employee.countDocuments(query);
    const employees = await Employee.find(query)
      .populate('branchId', 'branchName')
      .populate('managerId', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    // Compute assigned works & client stats for each employee (WorkAssignment + JobMaster)
    const statsMap = new Map<string, any>();
    const employeeIds = employees.map((employee: any) => employee._id);
    const [assignmentStats, jobStats] = employeeIds.length > 0
      ? await Promise.all([
          WorkAssignment.find({
            organizationId,
            employeeId: { $in: employeeIds },
            status: { $ne: 'Cancelled' },
          }),
          JobMaster.find({
            organizationId,
            status: { $ne: 'Unassigned' },
          }),
        ])
      : [[], []];

    const recordStat = (employeeKey: string, clientId: any, status: string) => {
      const stats = statsMap.get(employeeKey) || {
        totalWorks: 0,
        clients: new Set<string>(),
        pendingWorks: 0,
        completedWorks: 0,
      };
      stats.totalWorks += 1;
      if (clientId) stats.clients.add(String(clientId));
      if (['Pending', 'Assigned', 'In Progress', 'Paused', 'Under Review', 'Submitted for Review'].includes(status)) {
        stats.pendingWorks += 1;
      }
      if (['Completed', 'Filed'].includes(status)) {
        stats.completedWorks += 1;
      }
      statsMap.set(employeeKey, stats);
    };

    assignmentStats.forEach((assignment: any) => {
      recordStat(String(assignment.employeeId), assignment.clientId, assignment.status);
    });
    const employeeIdSet = new Set(employeeIds.map(String));
    jobStats.forEach((job: any) => {
      const targetIds = new Set<string>();
      if (job.employeeId) targetIds.add(String(job.employeeId));
      if (Array.isArray(job.employeeIds)) {
        job.employeeIds.forEach((eid: any) => eid && targetIds.add(String(eid)));
      }
      const worksCountForJob =
        Array.isArray(job.workMasterIds) && job.workMasterIds.length > 0
          ? job.workMasterIds.length
          : 1;
      targetIds.forEach((eid) => {
        if (!employeeIdSet.has(eid)) return;
        for (let i = 0; i < worksCountForJob; i += 1) {
          recordStat(eid, job.clientId, job.status);
        }
      });
    });

    const employeesWithStats = employees.map((emp: any) => {
      const empObj = emp.toObject();
      const stats = statsMap.get(String(emp._id)) || {
        totalWorks: 0,
        clients: new Set<string>(),
        pendingWorks: 0,
        completedWorks: 0,
      };
      return {
        ...empObj,
        assignedWorksCount: stats.totalWorks,
        assignedClientsCount: stats.clients.size,
        pendingWorksCount: stats.pendingWorks,
        completedWorksCount: stats.completedWorks,
      };
    });

    res.json({
      success: true,
      data: {
        employees: employeesWithStats,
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

export const createEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = employeeSchema.parse(req.body);

    const existingEmps = await Employee.find({ organizationId }).select('employeeCode');
    let maxSeq = 0;
    for (const e of existingEmps) {
      if (typeof e.employeeCode === 'string' && e.employeeCode.startsWith('EMP-')) {
        const num = parseInt(e.employeeCode.slice(4), 10);
        if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
      }
    }
    const employeeCode = `EMP-${String(maxSeq + 1).padStart(4, '0')}`;

    const { initialAssignments, createPortalAccount, portalPassword, portalRole, ...empFields } = validated;

    const employee = await Employee.create({
      ...empFields,
      email: empFields.email.toLowerCase(),
      employeeCode,
      organizationId,
    });

    if (createPortalAccount) {
      const normalizedEmail = empFields.email.toLowerCase();
      const existingUser = await User.findOne({ organizationId, email: normalizedEmail });
      if (existingUser) {
        await Promise.all([
          User.findByIdAndUpdate(existingUser._id, { employeeId: employee._id.toString() }),
          Employee.findByIdAndUpdate(employee._id, { userId: existingUser._id.toString() }),
        ]);
        employee.userId = existingUser._id.toString();
      } else {
        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(portalPassword || 'Password123!', salt);
        const createdUser = await User.create({
          organizationId,
          name: employee.name,
          email: normalizedEmail,
          passwordHash,
          role: portalRole || 'Employee',
          employeeId: employee._id.toString(),
          status: 'active',
        });
        await Employee.findByIdAndUpdate(employee._id, { userId: createdUser._id.toString() });
        employee.userId = createdUser._id.toString();
      }
    }

    // If initial assignments were provided in employee creation
    if (initialAssignments && Array.isArray(initialAssignments) && initialAssignments.length > 0) {
      for (const item of initialAssignments) {
        if (!item.clientId || !item.workMasterId) continue;
        const client = await Client.findOne({ _id: item.clientId, organizationId });
        const workMaster = await WorkMaster.findOne({ _id: item.workMasterId, organizationId });
        if (client && workMaster) {
          const assignCount = await WorkAssignment.countDocuments({ organizationId });
          const workCode = `WRK-${new Date().getFullYear()}-${String(assignCount + 1).padStart(4, '0')}`;
          const checklist = (workMaster.defaultChecklist || []).map((t: any) => ({
            title: t,
            completed: false,
          }));

          await WorkAssignment.create({
            organizationId,
            workCode,
            clientId: client._id,
            workMasterId: workMaster._id,
            employeeId: employee._id,
            assignedBy: req.user!.userId,
            dueDate: item.dueDate ? new Date(item.dueDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            priority: item.priority || workMaster.defaultPriority || 'Medium',
            remarks: item.remarks || `Assigned during employee onboarding: ${employee.name}`,
            status: 'Pending',
            checklist,
          });

          await ActivityLog.create({
            organizationId,
            actorId: req.user!.userId,
            actorName: req.user!.name,
            action: `Assigned ${workMaster.workName} for ${client.businessName || client.name} to ${employee.name}`,
            entityType: 'Work',
            icon: 'briefcase',
            color: 'blue',
          });
        }
      }
    }

    res.status(201).json({
      success: true,
      message: 'Employee created successfully',
      data: employee,
    });
  } catch (error) {
    next(error);
  }
};

export const updateEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const { createPortalAccount, portalPassword, portalRole, ...updateFields } = req.body;

    if (updateFields.email) {
      updateFields.email = String(updateFields.email).trim().toLowerCase();
    }

    const employee = await Employee.findOneAndUpdate(
      { _id: id, organizationId },
      updateFields,
      { new: true, runValidators: true }
    );

    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    if (createPortalAccount) {
      const normalizedEmail = String(employee.email || '').trim().toLowerCase();
      const existingUser = employee.userId
        ? await User.findById(employee.userId)
        : await User.findOne({ organizationId, email: normalizedEmail });

      if (existingUser) {
        const userUpdate: Record<string, any> = {
          employeeId: employee._id.toString(),
          name: employee.name,
          ...(portalRole ? { role: portalRole } : {}),
        };
        if (portalPassword && String(portalPassword).trim().length >= 6) {
          const salt = await bcrypt.genSalt(10);
          userUpdate.passwordHash = await bcrypt.hash(String(portalPassword).trim(), salt);
        }
        await Promise.all([
          User.findByIdAndUpdate(existingUser._id, userUpdate),
          Employee.findByIdAndUpdate(employee._id, { userId: existingUser._id.toString() }),
        ]);
        employee.userId = existingUser._id.toString();
      } else if (normalizedEmail) {
        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(portalPassword || 'Password123!', salt);
        const createdUser = await User.create({
          organizationId,
          name: employee.name,
          email: normalizedEmail,
          passwordHash,
          role: portalRole || 'Employee',
          employeeId: employee._id.toString(),
          status: 'active',
        });
        await Employee.findByIdAndUpdate(employee._id, { userId: createdUser._id.toString() });
        employee.userId = createdUser._id.toString();
      }
    }

    res.json({
      success: true,
      message: 'Employee updated successfully',
      data: employee,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const existing = await Employee.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const [allJobs, activeAssignmentsCount] = await Promise.all([
      JobMaster.find({ organizationId }),
      WorkAssignment.countDocuments({
        organizationId,
        employeeId: id,
        status: { $nin: ['Completed', 'Filed', 'Cancelled'] },
      }),
    ]);

    const linkedJobs = (allJobs as any[]).filter((j) => {
      if (j.employeeId && String(j.employeeId) === String(id)) return true;
      if (Array.isArray(j.employeeIds) && j.employeeIds.map(String).includes(String(id))) return true;
      if (Array.isArray(j.selectedEmployeeIds) && j.selectedEmployeeIds.map(String).includes(String(id))) return true;
      return false;
    });

    if (linkedJobs.length > 0 || activeAssignmentsCount > 0) {
      const reasons: string[] = [];
      if (linkedJobs.length > 0) reasons.push(`${linkedJobs.length} job(s) in Job Master`);
      if (activeAssignmentsCount > 0) reasons.push(`${activeAssignmentsCount} active work assignment(s)`);
      res.status(409).json({
        success: false,
        message: `Cannot delete/archive Employee "${existing.name}". They are linked to ${reasons.join(' and ')}. Please unassign, transfer, or delete those jobs first.`,
      });
      return;
    }

    await Employee.findOneAndUpdate(
      { _id: id, organizationId },
      { status: 'archived' },
      { new: true }
    );

    res.json({ success: true, message: 'Employee archived successfully' });
  } catch (error) {
    next(error);
  }
};

export const getEmployeeAssignedWorks = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const employee = await Employee.findOne({ _id: id, organizationId });
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const [workAssignments, jobs] = await Promise.all([
      WorkAssignment.find({
        organizationId,
        employeeId: id,
        status: { $ne: 'Cancelled' },
      })
        .populate('clientId', 'name businessName pan clientCode mobile email')
        .populate('workMasterId', 'workName category timeline defaultPriority defaultChecklist')
        .sort({ dueDate: 1 }),
      JobMaster.find({
        organizationId,
        status: { $ne: 'Unassigned' },
      })
        .populate('clientId', 'name businessName pan clientCode mobile email')
        .populate('workMasterId', 'workName category timeline defaultPriority')
        .sort({ assignedAt: -1 }),
    ]);

    const assignedJobs = jobs.filter((j: any) => {
      if (String(j.employeeId) === String(id)) return true;
      return Array.isArray(j.employeeIds) && j.employeeIds.map(String).includes(String(id));
    });

    const extraWorkIds = Array.from(
      new Set(
        assignedJobs.flatMap((j: any) =>
          Array.isArray(j.workMasterIds) ? j.workMasterIds.map(String) : []
        )
      )
    );
    const extraWorks =
      extraWorkIds.length > 0
        ? await WorkMaster.find({ organizationId, _id: { $in: extraWorkIds } })
        : [];
    const extraWorkMap = new Map<string, any>(extraWorks.map((w: any) => [String(w._id), w]));

    const normalizedJobs = assignedJobs.flatMap((j: any) => {
      const workIdsList: string[] =
        Array.isArray(j.workMasterIds) && j.workMasterIds.length > 0
          ? j.workMasterIds.map(String)
          : j.workMasterId
          ? [String(j.workMasterId._id || j.workMasterId)]
          : [];

      if (workIdsList.length <= 1) {
        return [
          {
            ...j,
            workCode: j.jobCode || '-',
            dueDate: j.dueDate || j.assignedAt,
            isJob: true,
          },
        ];
      }

      return workIdsList.map((wid) => ({
        ...j,
        _id: `${j._id}-${wid}`,
        workMasterId: extraWorkMap.get(wid) || j.workMasterId,
        workCode: j.jobCode || '-',
        dueDate: j.dueDate || j.assignedAt,
        isJob: true,
      }));
    });

    const works = [...normalizedJobs, ...workAssignments];

    // Client-wise grouping so you see which works are assigned for which client & count
    const clientMap = new Map<string, any>();
    works.forEach((w: any) => {
      const client = w.clientId as any;
      if (!client) return;
      const cid = client._id ? client._id.toString() : 'unknown';
      if (!clientMap.has(cid)) {
        clientMap.set(cid, {
          clientId: cid,
          clientName: client.businessName || client.name,
          clientCode: client.clientCode || 'N/A',
          pan: client.pan || 'N/A',
          mobile: client.mobile || '',
          email: client.email || '',
          worksCount: 0,
          works: [],
        });
      }
      const clientGroup = clientMap.get(cid);
      clientGroup.worksCount += 1;
      clientGroup.works.push(w);
    });

    const clientSummary = Array.from(clientMap.values());

    res.json({
      success: true,
      data: works,
      employee: {
        _id: employee._id,
        name: employee.name,
        employeeCode: employee.employeeCode,
        designation: employee.designation,
        department: employee.department,
        email: employee.email,
        mobile: employee.mobile,
      },
      clientSummary,
      stats: {
        totalWorks: works.length,
        uniqueClients: clientSummary.length,
        pending: works.filter((w: any) =>
          ['Pending', 'Assigned', 'In Progress', 'Paused', 'Under Review', 'Submitted for Review'].includes(w.status)
        ).length,
        completed: works.filter((w: any) => ['Completed', 'Filed'].includes(w.status)).length,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const assignWorkToEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    // Flow Rule 2: Cannot assign work if Tax Master has no taxes
    const taxMasterCount = await TaxMaster.countDocuments({
      organizationId,
      status: { $ne: 'Archived' },
    });

    if (taxMasterCount === 0) {
      res.status(400).json({
        success: false,
        message: 'Cannot assign work. Practice Management flow requires configured taxes in Tax Master & Compliance first.',
      });
      return;
    }

    const { clientId, workMasterId, dueDate, priority = 'Medium', remarks } = req.body;

    const employee = await Employee.findOne({ _id: id, organizationId });
    if (!employee) {
      res.status(404).json({ success: false, message: 'Employee not found' });
      return;
    }

    const client = await Client.findOne({ _id: clientId, organizationId });
    if (!client) {
      res.status(404).json({ success: false, message: 'Client not found' });
      return;
    }

    const workMaster = await WorkMaster.findOne({ _id: workMasterId, organizationId });
    if (!workMaster) {
      res.status(404).json({ success: false, message: 'Work template not found' });
      return;
    }

    const count = await WorkAssignment.countDocuments({ organizationId });
    const workCode = `WRK-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;

    const checklist = (workMaster.defaultChecklist || []).map((item: any) => ({
      title: item,
      completed: false,
    }));

    const assignment = await WorkAssignment.create({
      organizationId,
      workCode,
      clientId: client._id,
      workMasterId: workMaster._id,
      employeeId: employee._id,
      assignedBy: req.user!.userId,
      dueDate: dueDate ? new Date(dueDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      priority: priority || workMaster.defaultPriority || 'Medium',
      remarks: remarks || `Assigned to ${employee.name} via Employee Master`,
      status: 'Pending',
      checklist,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Assigned ${workMaster.workName} for ${client.businessName || client.name} to ${employee.name}`,
      entityType: 'Work',
      entityId: assignment._id.toString(),
      icon: 'briefcase',
      color: 'blue',
    });

    res.status(201).json({
      success: true,
      message: `Successfully assigned ${workMaster.workName} to ${employee.name}`,
      data: assignment,
    });
  } catch (error) {
    next(error);
  }
};

// --- Employee Category Sub-Master ---
export const getEmployeeCategories = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const categories = await EmployeeCategory.find({ organizationId }).sort({ createdAt: 1 });
    res.json({ success: true, data: categories });
  } catch (error) {
    next(error);
  }
};

export const createEmployeeCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const name = String(req.body?.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ success: false, message: 'Category name must be at least 2 characters' });
      return;
    }
    const existing = await EmployeeCategory.findOne({ organizationId, name });
    if (existing) {
      res.status(409).json({ success: false, message: `Category "${name}" already exists` });
      return;
    }
    const category = await EmployeeCategory.create({ organizationId, name, status: 'active' });
    res.status(201).json({ success: true, message: 'Category created successfully', data: category });
  } catch (error) {
    next(error);
  }
};

export const updateEmployeeCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const name = String(req.body?.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ success: false, message: 'Category name must be at least 2 characters' });
      return;
    }
    const existing = await EmployeeCategory.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Category not found' });
      return;
    }
    const duplicate = await EmployeeCategory.findOne({ organizationId, name });
    if (duplicate && duplicate._id !== id) {
      res.status(409).json({ success: false, message: `Category "${name}" already exists` });
      return;
    }
    const updated = await EmployeeCategory.findOneAndUpdate({ _id: id, organizationId }, { name }, { new: true });
    res.json({ success: true, message: 'Category updated successfully', data: updated });
  } catch (error) {
    next(error);
  }
};

export const deleteEmployeeCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const existing = await EmployeeCategory.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Category not found' });
      return;
    }
    const usedCount = await Employee.countDocuments({
      organizationId,
      department: existing.name,
      status: { $ne: 'archived' },
    });
    if (usedCount > 0) {
      res.status(409).json({
        success: false,
        message: `Cannot delete Category "${existing.name}". It is assigned to ${usedCount} employee(s) in Employee Master. Please update or remove those employees first.`,
      });
      return;
    }
    await EmployeeCategory.findOneAndDelete({ _id: id, organizationId });
    res.json({ success: true, message: 'Category deleted successfully' });
  } catch (error) {
    next(error);
  }
};

// --- Employee Group Sub-Master ---
export const getEmployeeGroups = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const groups = await EmployeeGroup.find({ organizationId }).sort({ createdAt: 1 });
    res.json({ success: true, data: groups });
  } catch (error) {
    next(error);
  }
};

export const createEmployeeGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const name = String(req.body?.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ success: false, message: 'Group name must be at least 2 characters' });
      return;
    }
    const existing = await EmployeeGroup.findOne({ organizationId, name });
    if (existing) {
      res.status(409).json({ success: false, message: `Group "${name}" already exists` });
      return;
    }
    const group = await EmployeeGroup.create({ organizationId, name, status: 'active' });
    res.status(201).json({ success: true, message: 'Group created successfully', data: group });
  } catch (error) {
    next(error);
  }
};

export const updateEmployeeGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const name = String(req.body?.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ success: false, message: 'Group name must be at least 2 characters' });
      return;
    }
    const existing = await EmployeeGroup.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    const duplicate = await EmployeeGroup.findOne({ organizationId, name });
    if (duplicate && duplicate._id !== id) {
      res.status(409).json({ success: false, message: `Group "${name}" already exists` });
      return;
    }
    const updated = await EmployeeGroup.findOneAndUpdate({ _id: id, organizationId }, { name }, { new: true });
    res.json({ success: true, message: 'Group updated successfully', data: updated });
  } catch (error) {
    next(error);
  }
};

export const deleteEmployeeGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const existing = await EmployeeGroup.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    const usedCount = await Employee.countDocuments({
      organizationId,
      groupName: existing.name,
      status: { $ne: 'archived' },
    });
    if (usedCount > 0) {
      res.status(409).json({
        success: false,
        message: `Cannot delete Group "${existing.name}". It is assigned to ${usedCount} employee(s) in Employee Master. Please update or remove those employees first.`,
      });
      return;
    }
    await EmployeeGroup.findOneAndDelete({ _id: id, organizationId });
    res.json({ success: true, message: 'Group deleted successfully' });
  } catch (error) {
    next(error);
  }
};
