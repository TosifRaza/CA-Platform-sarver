import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';

export const getGeneralSettings = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organization = await Organization.findById(req.user!.organizationId);
    if (!organization) {
      res.status(404).json({ success: false, message: 'Organization not found' });
      return;
    }

    res.json({ success: true, data: organization });
  } catch (error) {
    next(error);
  }
};

export const updateGeneralSettings = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { name, phone, email, address, settings } = req.body;

    const organization = await Organization.findByIdAndUpdate(
      organizationId,
      {
        ...(name && { name }),
        ...(phone && { phone }),
        ...(email && { email }),
        ...(address && { address }),
        ...(settings && { settings }),
      },
      { new: true }
    );

    res.json({ success: true, message: 'Settings updated successfully', data: organization });
  } catch (error) {
    next(error);
  }
};

export const getUsers = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const users = await User.find({ organizationId }).select('-passwordHash').sort({ createdAt: -1 });
    res.json({ success: true, data: users });
  } catch (error) {
    next(error);
  }
};

export const createUser = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const organizationId = req.user!.organizationId;
    const { name, email, password, role, employeeId } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();

    const existing = await User.findOne({ organizationId, email: normalizedEmail });
    if (existing) {
      res.status(409).json({ success: false, message: 'User with this email already exists' });
      return;
    }

    let linkedEmployee: any = null;
    if (employeeId) {
      linkedEmployee = await Employee.findOne({ _id: employeeId, organizationId });
    } else if (normalizedEmail) {
      linkedEmployee = await Employee.findOne({ organizationId, email: normalizedEmail });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password || 'Password123!', salt);

    const user = await User.create({
      organizationId,
      name: name || linkedEmployee?.name || 'Team Member',
      email: normalizedEmail,
      passwordHash,
      role: role || 'Employee',
      employeeId: linkedEmployee ? linkedEmployee._id.toString() : null,
      status: 'active',
    });

    if (linkedEmployee) {
      await Employee.findOneAndUpdate(
        { _id: linkedEmployee._id, organizationId },
        { userId: user._id.toString() }
      );
    }

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      data: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        employeeId: user.employeeId,
        status: user.status,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const updateUserRole = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user!.organizationId;
    const { role, status, employeeId, password } = req.body;

    if (String(id) === String(req.user!.userId) && role === 'Revoked') {
      res.status(400).json({
        success: false,
        message: 'You cannot revoke your own currently logged-in account.',
      });
      return;
    }

    const resolvedStatus =
      status !== undefined
        ? status
        : role === 'Revoked'
        ? 'revoked'
        : role
        ? 'active'
        : undefined;

    const updatePayload: Record<string, any> = {
      ...(role && { role }),
      ...(resolvedStatus && { status: resolvedStatus }),
      ...(employeeId !== undefined && { employeeId: employeeId || null }),
    };

    if (password && String(password).trim().length >= 6) {
      const salt = await bcrypt.genSalt(10);
      updatePayload.passwordHash = await bcrypt.hash(String(password).trim(), salt);
    }

    const user = await User.findOneAndUpdate(
      { _id: id, organizationId },
      updatePayload,
      { new: true }
    ).select('-passwordHash');

    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    if (employeeId) {
      await Employee.findOneAndUpdate(
        { _id: employeeId, organizationId },
        { userId: user._id.toString() }
      );
    }

    res.json({ success: true, message: 'User updated successfully', data: user });
  } catch (error) {
    next(error);
  }
};
