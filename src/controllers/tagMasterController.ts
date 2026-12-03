import { Request, Response, NextFunction } from 'express';
import { TagMaster, Client } from '../models/prismaModels.js';
import { ActivityLog } from '../models/Operations.js';
import { tagMasterSchema } from '../validators/index.js';

export const getTags = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { status } = req.query;

    const query: any = { organizationId };
    if (status && status !== 'All') {
      query.status = status;
    }

    const tags = await TagMaster.find(query).sort({ createdAt: 1 });
    const clients = await Client.find({ organizationId, status: { $ne: 'archived' } }).select('tagId');

    const countMap = new Map<string, number>();
    for (const c of clients) {
      if (c.tagId) {
        countMap.set(c.tagId, (countMap.get(c.tagId) || 0) + 1);
      }
    }

    const enriched = tags.map((t: any) => ({
      ...t,
      linkedClientsCount: countMap.get(t._id) || 0,
    }));

    res.json({
      success: true,
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

export const createTag = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const validated = tagMasterSchema.parse(req.body);

    const existing = await TagMaster.findOne({
      organizationId,
      tagName: validated.tagName,
    });
    if (existing) {
      res.status(409).json({
        success: false,
        message: `Tag "${validated.tagName}" already exists.`,
      });
      return;
    }

    const tag = await TagMaster.create({
      organizationId,
      tagName: validated.tagName,
      status: validated.status || 'active',
    });

    await ActivityLog.create({
      organizationId,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      action: `Created Tag Master: ${tag.tagName}`,
      entityType: 'TagMaster',
      entityId: tag._id.toString(),
      icon: 'tag',
      color: 'blue',
    });

    res.status(201).json({
      success: true,
      message: 'Tag created successfully',
      data: tag,
    });
  } catch (error) {
    next(error);
  }
};

export const updateTag = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const validated = tagMasterSchema.parse(req.body);

    const existing = await TagMaster.findOne({ _id: id, organizationId });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Tag not found' });
      return;
    }

    const duplicate = await TagMaster.findOne({
      organizationId,
      tagName: validated.tagName,
    });
    if (duplicate && duplicate._id !== id) {
      res.status(409).json({
        success: false,
        message: `Tag "${validated.tagName}" already exists.`,
      });
      return;
    }

    const updated = await TagMaster.findOneAndUpdate(
      { _id: id, organizationId },
      {
        tagName: validated.tagName,
        status: validated.status || existing.status,
      },
      { new: true }
    );

    res.json({
      success: true,
      message: 'Tag updated successfully',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteTag = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;

    const linkedCount = await Client.countDocuments({
      organizationId,
      tagId: id,
      status: { $ne: 'archived' },
    });

    if (linkedCount > 0) {
      res.status(409).json({
        success: false,
        message: `Cannot delete this tag. It is currently assigned to ${linkedCount} client(s) in Client Master. Please remove this tag from those clients first.`,
      });
      return;
    }

    const deleted = await TagMaster.findOneAndDelete({ _id: id, organizationId });
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Tag not found' });
      return;
    }

    res.json({
      success: true,
      message: 'Tag deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};
