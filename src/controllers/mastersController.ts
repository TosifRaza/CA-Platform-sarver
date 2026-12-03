import { Request, Response, NextFunction } from 'express';
import { FinancialYear, Branch, Service } from '../models/Masters.js';
import { DocumentCategory } from '../models/Document.js';
import { TaxMaster } from '../models/TaxMaster.js';

// Financial Years
export const getFinancialYears = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const years = await FinancialYear.find({ organizationId }).sort({ yearName: -1 });
    res.json({ success: true, data: years });
  } catch (error) {
    next(error);
  }
};

export const createFinancialYear = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { yearName, assessmentYear, startDate, endDate, isCurrent } = req.body;
    const trimmedName = String(yearName || '').trim();
    const trimmedAy = String(assessmentYear || '').trim();

    if (!trimmedName || !trimmedAy || !startDate || !endDate) {
      res.status(400).json({
        success: false,
        message: 'Financial Year Name, Assessment Year, Start Date, and End Date are required',
      });
      return;
    }

    const existing = await FinancialYear.findOne({ organizationId, yearName: trimmedName });
    if (existing) {
      res.status(400).json({
        success: false,
        message: `Financial Year "${trimmedName}" already exists`,
      });
      return;
    }

    if (isCurrent) {
      await FinancialYear.updateMany({ organizationId }, { isCurrent: false });
    }

    const fy = await FinancialYear.create({
      organizationId,
      yearName: trimmedName,
      assessmentYear: trimmedAy,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      isCurrent: !!isCurrent,
    });

    res.status(201).json({ success: true, message: 'Financial year created', data: fy });
  } catch (error) {
    next(error);
  }
};

export const updateFinancialYear = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const existing = await FinancialYear.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Financial year not found' });
      return;
    }

    const { yearName, assessmentYear, startDate, endDate, isCurrent } = req.body;
    const trimmedName = yearName !== undefined ? String(yearName).trim() : existing.yearName;

    if (trimmedName !== existing.yearName) {
      const duplicate = await FinancialYear.findOne({ organizationId, yearName: trimmedName });
      if (duplicate) {
        res.status(400).json({
          success: false,
          message: `Financial Year "${trimmedName}" already exists`,
        });
        return;
      }
    }

    if (isCurrent) {
      await FinancialYear.updateMany({ organizationId }, { isCurrent: false });
    }

    const fy = await FinancialYear.findOneAndUpdate(
      { _id: id, organizationId },
      {
        yearName: trimmedName,
        assessmentYear: assessmentYear !== undefined ? String(assessmentYear).trim() : existing.assessmentYear,
        startDate: startDate ? new Date(startDate) : existing.startDate,
        endDate: endDate ? new Date(endDate) : existing.endDate,
        ...(isCurrent !== undefined ? { isCurrent: !!isCurrent } : {}),
      },
      { new: true }
    );

    res.json({ success: true, message: 'Financial year updated', data: fy });
  } catch (error) {
    next(error);
  }
};

export const deleteFinancialYear = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const existing = await FinancialYear.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Financial year not found' });
      return;
    }

    const linkedCalendars = await TaxMaster.find({
      organizationId,
      applicableFinancialYear: existing.yearName,
    });
    const configuredCalendars = (linkedCalendars as any[]).filter(
      (t) => Array.isArray(t.filingSchedule) && t.filingSchedule.length > 0
    );

    if (configuredCalendars.length > 0) {
      const taxNames = Array.from(new Set(configuredCalendars.map((t: any) => t.taxName || 'Tax'))).slice(0, 4);
      const deleteOrder = [
        {
          step: 1,
          module: 'Tax Calendar',
          action: `Clear ${configuredCalendars.length} saved calendar(s) for FY ${existing.yearName}`,
          items: taxNames,
        },
        {
          step: 2,
          module: 'Financial Year Master',
          action: `Finally, delete Financial Year "${existing.yearName}"`,
          items: [existing.yearName],
          isFinalTarget: true,
        },
      ];
      res.status(409).json({
        success: false,
        message: `Cannot delete Financial Year "${existing.yearName}". Clear its saved Tax Calendar(s) (${taxNames.join(', ')}) first.`,
        deleteOrder,
      });
      return;
    }

    await FinancialYear.findOneAndDelete({ _id: id, organizationId });
    res.json({ success: true, message: `Financial Year "${existing.yearName}" deleted` });
  } catch (error) {
    next(error);
  }
};

export const setActiveFinancialYear = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    await FinancialYear.updateMany({ organizationId }, { isCurrent: false });
    const fy = await FinancialYear.findOneAndUpdate({ _id: id, organizationId }, { isCurrent: true }, { new: true });

    res.json({ success: true, message: 'Active financial year updated', data: fy });
  } catch (error) {
    next(error);
  }
};

// Branches
export const getBranches = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const branches = await Branch.find({ organizationId }).populate('managerId', 'name email');
    res.json({ success: true, data: branches });
  } catch (error) {
    next(error);
  }
};

export const createBranch = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const branch = await Branch.create({ ...req.body, organizationId });
    res.status(201).json({ success: true, message: 'Branch created', data: branch });
  } catch (error) {
    next(error);
  }
};

export const updateBranch = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const branch = await Branch.findOneAndUpdate({ _id: id, organizationId }, req.body, { new: true });
    res.json({ success: true, message: 'Branch updated', data: branch });
  } catch (error) {
    next(error);
  }
};

export const deleteBranch = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    await Branch.findOneAndDelete({ _id: id, organizationId });
    res.json({ success: true, message: 'Branch deleted' });
  } catch (error) {
    next(error);
  }
};

// Services
export const getServices = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const services = await Service.find({ organizationId }).sort({ category: 1, serviceName: 1 });
    res.json({ success: true, data: services });
  } catch (error) {
    next(error);
  }
};

export const createService = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const service = await Service.create({ ...req.body, organizationId });
    res.status(201).json({ success: true, message: 'Service created', data: service });
  } catch (error) {
    next(error);
  }
};

export const updateService = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const service = await Service.findOneAndUpdate({ _id: id, organizationId }, req.body, { new: true });
    res.json({ success: true, message: 'Service updated', data: service });
  } catch (error) {
    next(error);
  }
};

export const deleteService = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    await Service.findOneAndDelete({ _id: id, organizationId });
    res.json({ success: true, message: 'Service deleted' });
  } catch (error) {
    next(error);
  }
};

// Document Categories
export const getDocumentCategories = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const categories = await DocumentCategory.find({ organizationId }).sort({ name: 1 });
    res.json({ success: true, data: categories });
  } catch (error) {
    next(error);
  }
};

export const createDocumentCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const name = String(req.body.name || '').trim();
    if (!name) {
      res.status(400).json({ success: false, message: 'Document name is required' });
      return;
    }

    const code = String(req.body.code || name)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase() || 'DOCUMENT';
    const duplicate = await DocumentCategory.findOne({ organizationId, code });
    if (duplicate) {
      res.status(409).json({ success: false, message: 'This document name already exists' });
      return;
    }

    const category = await DocumentCategory.create({ name, code, organizationId });
    res.status(201).json({ success: true, message: 'Document name created', data: category });
  } catch (error) {
    next(error);
  }
};

export const updateDocumentCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { id } = req.params;
    const name = String(req.body.name || '').trim();
    if (!name) {
      res.status(400).json({ success: false, message: 'Document name is required' });
      return;
    }

    const code = String(req.body.code || name)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase() || 'DOCUMENT';

    const duplicate = await DocumentCategory.findOne({ organizationId, code });
    if (duplicate && String(duplicate._id) !== String(id)) {
      res.status(409).json({ success: false, message: 'This document name already exists' });
      return;
    }

    const updated = await DocumentCategory.findOneAndUpdate(
      { _id: id, organizationId },
      { name, code },
      { new: true }
    );
    if (!updated) {
      res.status(404).json({ success: false, message: 'Document name not found' });
      return;
    }

    res.json({ success: true, message: 'Document name updated', data: updated });
  } catch (error) {
    next(error);
  }
};

export const deleteDocumentCategory = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { id } = req.params;
    const deleted = await DocumentCategory.findOneAndDelete({ _id: id, organizationId });
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Document name not found' });
      return;
    }
    res.json({ success: true, message: 'Document name deleted' });
  } catch (error) {
    next(error);
  }
};
