import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { User, IUser } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { Employee } from '../models/Employee.js';
import { EmployeeCategory, EmployeeGroup } from '../models/prismaModels.js';
import { ActivityLog } from '../models/Operations.js';
import { loginSchema, registerSchema, employeeRegisterSchema } from '../validators/index.js';

const JWT_SECRET = process.env.JWT_SECRET || 'ca_proflow_super_secret_jwt_key_2026_xyz9876';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'ca_proflow_super_refresh_jwt_key_2026_abc1234';

const resolveEmployeeIdForUser = async (user: IUser): Promise<string | null> => {
  if (user.employeeId) return String(user.employeeId);
  const emp = await Employee.findOne({
    organizationId: user.organizationId.toString(),
    $or: [{ userId: user._id.toString() }, { email: user.email.toLowerCase() }],
  });
  if (!emp) return null;
  const empId = String(emp._id);
  await Promise.all([
    User.findByIdAndUpdate(user._id.toString(), { employeeId: empId }),
    emp.userId ? Promise.resolve() : Employee.findByIdAndUpdate(empId, { userId: user._id.toString() }),
  ]);
  return empId;
};

const generateTokens = (user: IUser, employeeId?: string | null) => {
  const payload = {
    userId: user._id.toString(),
    organizationId: user.organizationId.toString(),
    email: user.email,
    role: user.role,
    name: user.name,
    employeeId: employeeId ?? user.employeeId ?? null,
  };

  const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: '8h' });
  const refreshToken = jwt.sign(payload, JWT_REFRESH_SECRET, { expiresIn: '7d' });

  return { accessToken, refreshToken };
};

export const login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const validated = loginSchema.parse(req.body);

    const user = await User.findOne({ email: validated.email.toLowerCase() });
    if (!user) {
      res.status(401).json({ success: false, message: 'Invalid email or password' });
      return;
    }

    if (user.status !== 'active' || user.role === 'Revoked') {
      res.status(403).json({
        success: false,
        message:
          user.role === 'Revoked'
            ? 'Your access has been revoked by an administrator.'
            : 'Account is deactivated. Contact administrator.',
      });
      return;
    }

    const isMatch = await bcrypt.compare(validated.password, user.passwordHash);
    if (!isMatch) {
      res.status(401).json({ success: false, message: 'Invalid email or password' });
      return;
    }

    user.lastLogin = new Date();
    await user.save();

    const organization = await Organization.findById(user.organizationId);
    const employeeId = await resolveEmployeeIdForUser(user);
    const { accessToken, refreshToken } = generateTokens(user, employeeId);

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        token: accessToken,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
          employeeId,
          avatar: user.avatar,
        },
        organization: organization
          ? {
              id: organization._id,
              name: organization.name,
              logo: organization.logo,
              settings: organization.settings,
            }
          : null,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const register = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const validated = registerSchema.parse(req.body);

    const existingUser = await User.findOne({ email: validated.email.toLowerCase() });
    if (existingUser) {
      res.status(409).json({ success: false, message: 'Email is already registered' });
      return;
    }

    // Create Organization
    const organization = await Organization.create({
      name: validated.organizationName,
      email: validated.email.toLowerCase(),
      phone: validated.phone,
    });

    // Hash Password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(validated.password, salt);

    // Create Super Admin / CA Admin
    const user = await User.create({
      organizationId: organization._id,
      name: validated.name,
      email: validated.email.toLowerCase(),
      passwordHash,
      role: 'CA Admin',
      status: 'active',
    });

    const { accessToken } = generateTokens(user);

    res.status(201).json({
      success: true,
      message: 'Account created successfully',
      data: {
        token: accessToken,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
        organization: {
          id: organization._id,
          name: organization.name,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getEmployeeRegistrationOptions = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organization =
      (await Organization.findOne({ name: 'RIZ & Associates' })) ||
      (await Organization.findOne({}).sort({ createdAt: 1 }));

    if (!organization) {
      res.json({
        success: true,
        data: {
          organizationName: null,
          categories: [],
          groups: [],
        },
      });
      return;
    }

    const [categories, groups] = await Promise.all([
      EmployeeCategory.find({ organizationId: organization._id }).sort({ name: 1 }),
      EmployeeGroup.find({ organizationId: organization._id }).sort({ name: 1 }),
    ]);

    res.json({
      success: true,
      data: {
        organizationName: organization.name,
        categories: categories.map((c: any) => ({ _id: c._id, name: c.name })),
        groups: groups.map((g: any) => ({ _id: g._id, name: g.name })),
      },
    });
  } catch (error) {
    next(error);
  }
};

export const registerEmployee = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const validated = employeeRegisterSchema.parse(req.body);
    const normalizedEmail = validated.email.trim().toLowerCase();

    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      res.status(409).json({ success: false, message: 'Email is already registered' });
      return;
    }

    // Check if Admin already created an Employee record with this email
    let matchedEmployee = await Employee.findOne({ email: normalizedEmail });
    let organization: any = null;

    if (matchedEmployee) {
      organization = await Organization.findById(matchedEmployee.organizationId);
    }
    if (!organization) {
      organization =
        (await Organization.findOne({ name: 'RIZ & Associates' })) ||
        (await Organization.findOne({}).sort({ createdAt: 1 }));
    }
    if (!organization) {
      res.status(400).json({
        success: false,
        message: 'No firm workspace exists yet. Please ask Admin to register the firm first.',
      });
      return;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(validated.password, salt);

    const normalizedGroupName = validated.groupName?.trim() || null;

    if (!matchedEmployee) {
      const existingEmps = await Employee.find({ organizationId: organization._id }).select('employeeCode');
      let maxSeq = 0;
      for (const e of existingEmps) {
        if (typeof e.employeeCode === 'string' && e.employeeCode.startsWith('EMP-')) {
          const num = parseInt(e.employeeCode.slice(4), 10);
          if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
        }
      }
      const employeeCode = `EMP-${String(maxSeq + 1).padStart(4, '0')}`;
      matchedEmployee = await Employee.create({
        organizationId: organization._id,
        employeeCode,
        name: validated.name.trim(),
        email: normalizedEmail,
        mobile: validated.mobile.trim(),
        designation: validated.designation.trim(),
        department: validated.department.trim(),
        groupName: normalizedGroupName,
        status: 'active',
      });
    } else {
      matchedEmployee = await Employee.findByIdAndUpdate(
        matchedEmployee._id,
        {
          name: validated.name.trim(),
          mobile: validated.mobile.trim(),
          designation: validated.designation.trim(),
          department: validated.department.trim(),
          groupName: normalizedGroupName ?? matchedEmployee.groupName ?? null,
          status: 'active',
        },
        { new: true }
      );
    }

    const user = await User.create({
      organizationId: organization._id,
      name: validated.name.trim(),
      email: normalizedEmail,
      passwordHash,
      role: 'Employee',
      employeeId: matchedEmployee._id.toString(),
      status: 'active',
    });

    await Employee.findByIdAndUpdate(matchedEmployee._id, {
      userId: user._id.toString(),
    });

    await ActivityLog.create({
      organizationId: organization._id,
      actorId: user._id.toString(),
      actorName: user.name,
      action: `New employee registered via portal: ${matchedEmployee.name} (${matchedEmployee.designation} · ${matchedEmployee.department})`,
      entityType: 'Employee',
      entityId: matchedEmployee._id.toString(),
      icon: 'user-plus',
      color: 'blue',
    });

    const { accessToken, refreshToken } = generateTokens(user, matchedEmployee._id.toString());

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.status(201).json({
      success: true,
      message: 'Employee account created successfully',
      data: {
        token: accessToken,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
          employeeId: matchedEmployee._id.toString(),
        },
        organization: {
          id: organization._id,
          name: organization.name,
          logo: organization.logo,
          settings: organization.settings,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const refreshToken = async (req: Request, res: Response): Promise<void> => {
  try {
    const token = req.cookies?.refreshToken || req.body?.refreshToken;
    if (!token) {
      res.status(401).json({ success: false, message: 'Refresh token required' });
      return;
    }

    const decoded = jwt.verify(token, JWT_REFRESH_SECRET) as any;
    const user = await User.findById(decoded.userId);
    if (!user || user.status !== 'active') {
      res.status(401).json({ success: false, message: 'Invalid session' });
      return;
    }

    const tokens = generateTokens(user);
    res.json({
      success: true,
      data: { token: tokens.accessToken },
    });
  } catch (error) {
    res.status(401).json({ success: false, message: 'Expired or invalid refresh token' });
  }
};

export const getMe = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const user = await User.findById(req.user?.userId).select('-passwordHash');
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    const organization = await Organization.findById(user.organizationId);
    const employeeId = await resolveEmployeeIdForUser(user);

    res.json({
      success: true,
      data: {
        user: {
          ...user,
          id: user._id,
          employeeId,
        },
        organization,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const logout = async (_req: Request, res: Response): Promise<void> => {
  res.clearCookie('refreshToken');
  res.json({ success: true, message: 'Logged out successfully' });
};
