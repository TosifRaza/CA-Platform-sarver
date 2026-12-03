import { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import { DocumentCategory, DocumentModel } from '../models/Document.js';
import { Client } from '../models/prismaModels.js';
import { ActivityLog } from '../models/Operations.js';

const removeFileQuietly = (filePath?: string | null) => {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup errors
  }
};

const populateDocumentQuery = (query: any) =>
  query
    .populate('clientId', 'name businessName clientCode pan email mobile')
    .populate('workAssignmentId', 'workCode')
    .populate('categoryId', 'name code')
    .populate('uploadedBy', 'name');

export const getDocuments = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const {
      clientId,
      workAssignmentId,
      categoryId,
      availabilityStatus,
      workflowStage,
      search,
      page = '1',
      limit = '50',
    } = req.query;

    const baseQuery: any = { organizationId };

    if (clientId && clientId !== 'All') baseQuery.clientId = clientId;
    if (workAssignmentId) baseQuery.workAssignmentId = workAssignmentId;
    if (categoryId && categoryId !== 'All') baseQuery.categoryId = categoryId;
    if (search) {
      baseQuery.$or = [
        { documentName: { $regex: search, $options: 'i' } },
        { originalName: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
      ];
    }

    const query: any = { ...baseQuery };

    if (availabilityStatus && availabilityStatus !== 'All') {
      query.availabilityStatus = availabilityStatus;
    }

    const pendingCheckCondition = {
      $and: [
        baseQuery,
        { availabilityStatus: 'Not Available' },
        { emailRequestedAt: null },
        {
          $or: [
            { internalCheckStatus: null },
            { internalCheckStatus: { $ne: 'Not Available Internally' } },
          ],
        },
      ],
    };

    const readyToRequestCondition = {
      $and: [
        baseQuery,
        { availabilityStatus: 'Not Available' },
        { internalCheckStatus: 'Not Available Internally' },
        { emailRequestedAt: null },
      ],
    };

    const requestedCondition = {
      $and: [
        baseQuery,
        { availabilityStatus: 'Not Available' },
        { emailRequestedAt: { $ne: null } },
      ],
    };

    let finalQuery: any = query;
    if (workflowStage && workflowStage !== 'All') {
      if (workflowStage === 'available') {
        finalQuery = { ...query, availabilityStatus: { $ne: 'Not Available' } };
      } else if (workflowStage === 'pending_check') {
        finalQuery = pendingCheckCondition;
      } else if (workflowStage === 'ready_to_request') {
        finalQuery = readyToRequestCondition;
      } else if (workflowStage === 'requested') {
        finalQuery = requestedCondition;
      }
    }

    const pageNum = parseInt(page as string, 10) || 1;
    const limitNum = parseInt(limit as string, 10) || 50;
    const skip = (pageNum - 1) * limitNum;

    const [
      total,
      documents,
      allTotal,
      availableCount,
      notAvailableCount,
      pendingCheckCount,
      readyToRequestCount,
      requestedCount,
    ] = await Promise.all([
      DocumentModel.countDocuments(finalQuery),
      populateDocumentQuery(DocumentModel.find(finalQuery))
        .sort({ updatedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      DocumentModel.countDocuments(baseQuery),
      DocumentModel.countDocuments({
        ...baseQuery,
        availabilityStatus: { $ne: 'Not Available' },
      }),
      DocumentModel.countDocuments({
        ...baseQuery,
        availabilityStatus: 'Not Available',
      }),
      DocumentModel.countDocuments(pendingCheckCondition),
      DocumentModel.countDocuments(readyToRequestCondition),
      DocumentModel.countDocuments(requestedCondition),
    ]);

    res.json({
      success: true,
      data: {
        documents,
        stats: {
          total: allTotal,
          filteredTotal: total,
          available: availableCount,
          notAvailable: notAvailableCount,
          pendingCheck: pendingCheckCount,
          readyToRequest: readyToRequestCount,
          requested: requestedCount,
        },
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

export const uploadDocument = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const file = req.file;

    const {
      clientId,
      workAssignmentId,
      categoryId,
      documentName: rawDocumentName,
      availabilityStatus: rawStatus,
      internalCheckStatus: rawInternalCheck,
      description,
    } = req.body;

    // Allow saving without a file: automatically becomes "Not Available"
    const availabilityStatus = file
      ? 'Available'
      : rawStatus === 'Available'
      ? 'Not Available'
      : 'Not Available';

    let resolvedDocName = typeof rawDocumentName === 'string' ? rawDocumentName.trim() : '';
    if (!resolvedDocName && categoryId) {
      const cat = await DocumentCategory.findOne({ _id: categoryId, organizationId });
      if (cat?.name) resolvedDocName = cat.name;
    }
    if (!resolvedDocName && file?.originalname) {
      resolvedDocName = file.originalname;
    }

    // Strictly prevent duplicate (client + document) records - existing records must be edited instead
    if (clientId && (categoryId || resolvedDocName)) {
      const existingList = await DocumentModel.find({ organizationId, clientId });
      const normalizedTarget = resolvedDocName.toLowerCase();
      const duplicate = existingList.find((item: any) => {
        if (categoryId && item.categoryId && String(item.categoryId) === String(categoryId)) {
          return true;
        }
        if (normalizedTarget && (item.documentName || '').trim().toLowerCase() === normalizedTarget) {
          return true;
        }
        return false;
      });

      if (duplicate) {
        if (file?.path) removeFileQuietly(file.path);
        res.status(409).json({
          success: false,
          message: `"${resolvedDocName || 'This document'}" is already added for this client. Please edit the existing record instead.`,
        });
        return;
      }
    }

    const internalCheckStatus =
      availabilityStatus === 'Not Available'
        ? rawInternalCheck || 'Pending'
        : null;

    const doc = await DocumentModel.create({
      organizationId,
      clientId: clientId || undefined,
      workAssignmentId: workAssignmentId || undefined,
      categoryId: categoryId || undefined,
      documentName: resolvedDocName || undefined,
      availabilityStatus,
      internalCheckStatus,
      filename: file ? file.filename : null,
      originalName: file ? file.originalname : null,
      storagePath: file ? file.path : null,
      mimeType: file ? file.mimetype : null,
      fileSize: file ? file.size : 0,
      uploadedBy: req.user!.userId,
      description: description || undefined,
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action:
        availabilityStatus === 'Not Available'
          ? `Recorded document as Not Available: ${resolvedDocName || 'Document'}`
          : `Uploaded document: ${resolvedDocName || file?.originalname || 'Document'}`,
      entityType: 'Document',
      entityId: doc._id.toString(),
      icon: 'file-text',
      color: availabilityStatus === 'Not Available' ? 'orange' : 'blue',
    });

    const populated = await populateDocumentQuery(
      DocumentModel.findOne({ _id: doc._id, organizationId })
    );

    res.status(201).json({
      success: true,
      message:
        availabilityStatus === 'Not Available'
          ? 'Document saved as Not Available'
          : 'Document uploaded successfully',
      data: populated || doc,
    });
  } catch (error) {
    next(error);
  }
};

export const updateDocument = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const file = req.file;

    const existing = await DocumentModel.findOne({ _id: id, organizationId });
    if (!existing) {
      if (file?.path) removeFileQuietly(file.path);
      res.status(404).json({ success: false, message: 'Document not found' });
      return;
    }

    const {
      availabilityStatus: rawStatus,
      internalCheckStatus: rawInternalCheck,
      description,
      documentName,
      categoryId,
    } = req.body;
    const updateData: any = {};

    if (description !== undefined) updateData.description = description;
    if (documentName !== undefined && String(documentName).trim()) {
      updateData.documentName = String(documentName).trim();
    }
    if (categoryId !== undefined) {
      updateData.categoryId = categoryId || null;
    }

    if (file) {
      if (existing.storagePath) removeFileQuietly(existing.storagePath);
      updateData.availabilityStatus = 'Available';
      updateData.internalCheckStatus = null;
      updateData.emailRequestedAt = null;
      updateData.filename = file.filename;
      updateData.originalName = file.originalname;
      updateData.storagePath = file.path;
      updateData.mimeType = file.mimetype;
      updateData.fileSize = file.size;
      updateData.uploadedBy = req.user!.userId;
    } else if (rawStatus === 'Not Available') {
      if (existing.storagePath) removeFileQuietly(existing.storagePath);
      updateData.availabilityStatus = 'Not Available';
      updateData.internalCheckStatus = rawInternalCheck || existing.internalCheckStatus || 'Pending';
      updateData.filename = null;
      updateData.originalName = null;
      updateData.storagePath = null;
      updateData.mimeType = null;
      updateData.fileSize = 0;
      updateData.uploadedBy = req.user!.userId;
    } else if (rawInternalCheck !== undefined) {
      updateData.internalCheckStatus = rawInternalCheck || null;
    }

    const updated = await DocumentModel.findOneAndUpdate(
      { _id: id, organizationId },
      updateData,
      { new: true }
    );

    const populated = await populateDocumentQuery(
      DocumentModel.findOne({ _id: updated._id, organizationId })
    );

    res.json({
      success: true,
      message: file
        ? 'Document file updated & marked Available'
        : rawStatus === 'Not Available'
        ? 'Document marked as Not Available'
        : rawInternalCheck === 'Not Available Internally'
        ? 'Marked as Not Available Internally - ready to email client'
        : 'Document updated successfully',
      data: populated || updated,
    });
  } catch (error) {
    next(error);
  }
};

export const requestDocumentEmail = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const customMessage =
      typeof req.body?.customMessage === 'string' ? req.body.customMessage.trim() : '';

    const doc = await DocumentModel.findOne({ _id: id, organizationId });
    if (!doc) {
      res.status(404).json({ success: false, message: 'Document not found' });
      return;
    }

    const client = doc.clientId
      ? await Client.findOne({ _id: doc.clientId, organizationId })
      : null;

    const sentAt = new Date();
    await DocumentModel.findOneAndUpdate(
      { _id: id, organizationId },
      {
        internalCheckStatus: 'Not Available Internally',
        emailRequestedAt: sentAt,
      },
      { new: true }
    );

    const docLabel = doc.documentName || 'Required Document';
    const clientLabel = client?.businessName || client?.name || 'Client';

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Prepared client email request for missing document "${docLabel}" (${clientLabel})`,
      entityType: 'Document',
      entityId: doc._id.toString(),
      icon: 'mail',
      color: 'blue',
    });

    const populated = await populateDocumentQuery(
      DocumentModel.findOne({ _id: id, organizationId })
    );

    res.json({
      success: true,
      message: client?.email
        ? `Email request queued for ${client.email} (ready for Email API).`
        : 'Email request recorded! Add client email in Client Master to send via Email API.',
      data: {
        document: populated || doc,
        emailPreview: {
          to: client?.email || null,
          clientName: clientLabel,
          subject: `Document Required: ${docLabel} - ${clientLabel}`,
          documentName: docLabel,
          customMessage,
          sentAt,
          status: 'queued_for_email_api',
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const downloadDocument = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const doc = await DocumentModel.findOne({ _id: id, organizationId });
    if (!doc) {
      res.status(404).json({ success: false, message: 'Document not found' });
      return;
    }

    if (doc.availabilityStatus === 'Not Available' || !doc.storagePath) {
      res.status(404).json({ success: false, message: 'This document is marked as Not Available' });
      return;
    }

    if (!fs.existsSync(doc.storagePath)) {
      res.status(404).json({ success: false, message: 'File is missing on server storage' });
      return;
    }

    res.download(doc.storagePath, doc.originalName || doc.documentName || 'document');
  } catch (error) {
    next(error);
  }
};

export const deleteDocument = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const doc = await DocumentModel.findOneAndDelete({ _id: id, organizationId });
    if (!doc) {
      res.status(404).json({ success: false, message: 'Document not found' });
      return;
    }

    removeFileQuietly(doc.storagePath);

    res.json({ success: true, message: 'Document deleted successfully' });
  } catch (error) {
    next(error);
  }
};
