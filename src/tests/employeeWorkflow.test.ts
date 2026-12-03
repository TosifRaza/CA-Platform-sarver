import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { connectDB, closeDB } from '../config/db.js';

describe('Employee Role, Job Acceptance, Daily Work Logs, Complete & Partial Transfers', () => {
  beforeAll(async () => {
    await connectDB();
  }, 30000);

  afterAll(async () => {
    await closeDB();
  });
  let adminToken = '';
  let empAToken = '';
  let empBToken = '';
  let empAId = '';
  let empBId = '';
  let clientId = '';
  let workMasterId = '';
  let jobId = '';

  const suffix = Date.now();
  const adminEmail = `ca.admin.${suffix}@testfirm.in`;
  const empAEmail = `emp.a.${suffix}@testfirm.in`;
  const empBEmail = `emp.b.${suffix}@testfirm.in`;

  it('registers Admin and creates two Employee Super User accounts with portal login', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      organizationName: `Test CA Firm ${suffix}`,
      name: 'Senior CA Admin',
      email: adminEmail,
      password: 'Password123!',
    });
    expect(reg.status).toBe(201);
    adminToken = reg.body.data.token;

    const createEmpA = await request(app)
      .post('/api/v1/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Aarav Mehta',
        email: empAEmail,
        mobile: '9876543210',
        designation: 'Senior Article',
        department: 'GST',
        status: 'active',
        createPortalAccount: true,
        portalPassword: 'Password123!',
        portalRole: 'Employee',
      });
    expect(createEmpA.status).toBe(201);
    empAId = createEmpA.body.data._id;

    const createEmpB = await request(app)
      .post('/api/v1/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Priya Sharma',
        email: empBEmail,
        mobile: '9876543211',
        designation: 'Tax Executive',
        department: 'Income Tax',
        status: 'active',
        createPortalAccount: true,
        portalPassword: 'Password123!',
        portalRole: 'Employee',
      });
    expect(createEmpB.status).toBe(201);
    empBId = createEmpB.body.data._id;

    // Both employees sign in
    const loginA = await request(app).post('/api/v1/auth/login').send({
      email: empAEmail,
      password: 'Password123!',
    });
    expect(loginA.status).toBe(200);
    expect(loginA.body.data.user.role).toBe('Employee');
    expect(loginA.body.data.user.employeeId).toBe(empAId);
    empAToken = loginA.body.data.token;

    const loginB = await request(app).post('/api/v1/auth/login').send({
      email: empBEmail,
      password: 'Password123!',
    });
    expect(loginB.status).toBe(200);
    expect(loginB.body.data.user.employeeId).toBe(empBId);
    empBToken = loginB.body.data.token;
  }, 20000);

  it('shows Admin-assigned job immediately in Employee portal, supports Accept & Daily Log (Did Not Start -> Worked)', async () => {
    const jobRes = await request(app)
      .post('/api/v1/jobs/from-mapping')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        jobType: 'Internal',
        jobTitle: 'GSTR-3B Monthly Reconciliation Review',
        employeeIds: [empAId],
        isAssigned: true,
        priority: 'High',
      });
    expect(jobRes.status).toBe(201);
    jobId = jobRes.body.data._id;

    // Employee A immediately sees the pending job
    const myJobs1 = await request(app)
      .get('/api/v1/jobs/my-jobs')
      .set('Authorization', `Bearer ${empAToken}`);
    expect(myJobs1.status).toBe(200);
    expect(myJobs1.body.data.summary.pendingAcceptance).toBe(1);
    expect(myJobs1.body.data.jobs[0].myAssignment.acceptanceStatus).toBe('Pending');

    // Employee A accepts the job
    const acceptRes = await request(app)
      .patch(`/api/v1/jobs/${jobId}/respond`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ action: 'accept' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.acceptanceStatus).toBe('Accepted');

    // Employee A logs "Did Not Start"
    const dnsRes = await request(app)
      .post(`/api/v1/jobs/${jobId}/daily-log`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({
        workStatus: 'Did Not Start',
        summary: 'Waiting for client sales register',
      });
    expect(dnsRes.status).toBe(201);
    expect(dnsRes.body.data.workStatus).toBe('Did Not Start');

    // Admin sees "Did Not Start" in Team Activity Overview
    const adminOverview1 = await request(app)
      .get('/api/v1/employee-activity/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminOverview1.status).toBe(200);
    expect(adminOverview1.body.data.kpis.didNotStartToday).toBeGreaterThanOrEqual(1);

    // Employee A later works on it and updates today's log
    const workedRes = await request(app)
      .post(`/api/v1/jobs/${jobId}/daily-log`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({
        workStatus: 'Worked',
        summary: 'Reconciled GSTR-2B vs Purchase Register',
        hoursSpent: 2.5,
      });
    expect(workedRes.status).toBe(200);
    expect(workedRes.body.data.workStatus).toBe('Worked');
  }, 20000);

  it('supports Employee Partial Transfer, Employee Rejection, and Admin Complete Transfer revoking old employee access', async () => {
    // Employee A partially shares the job with Employee B
    const partialRes = await request(app)
      .post(`/api/v1/jobs/${jobId}/switch-employee`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({
        toEmployeeId: empBId,
        transferType: 'Partial',
        reason: 'Need help verifying ITC mismatch',
      });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.data.switchLog.transferType).toBe('Partial');
    expect(partialRes.body.data.switchLog.initiatedByRole).toBe('Employee');

    // Both Employee A and Employee B see the job
    const myJobsA = await request(app)
      .get('/api/v1/jobs/my-jobs')
      .set('Authorization', `Bearer ${empAToken}`);
    const myJobsB = await request(app)
      .get('/api/v1/jobs/my-jobs')
      .set('Authorization', `Bearer ${empBToken}`);
    expect(myJobsA.body.data.jobs.some((j: any) => j._id === jobId)).toBe(true);
    expect(myJobsB.body.data.jobs.some((j: any) => j._id === jobId)).toBe(true);

    // Employee B rejects with reason
    const rejectRes = await request(app)
      .patch(`/api/v1/jobs/${jobId}/respond`)
      .set('Authorization', `Bearer ${empBToken}`)
      .send({ action: 'reject', reason: 'Busy with statutory audit today' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.acceptanceStatus).toBe('Rejected');

    // Admin sees Employee B's rejection clearly in Team Activity
    const adminOverview2 = await request(app)
      .get('/api/v1/employee-activity/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminOverview2.status).toBe(200);
    expect(adminOverview2.body.data.kpis.rejectedCount).toBeGreaterThanOrEqual(1);
    expect(
      adminOverview2.body.data.transfers.some(
        (t: any) => t.transferType === 'Partial' && t.initiatedByRole === 'Employee'
      )
    ).toBe(true);

    // Admin performs a Complete Transfer from Employee A to Employee B
    const completeRes = await request(app)
      .post(`/api/v1/jobs/${jobId}/switch-employee`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        fromEmployeeId: empAId,
        toEmployeeId: empBId,
        transferType: 'Complete',
        reason: 'Full handover to Priya for final filing',
      });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.data.switchLog.transferType).toBe('Complete');

    // Employee A can no longer see or log work on the job
    const myJobsAAfter = await request(app)
      .get('/api/v1/jobs/my-jobs')
      .set('Authorization', `Bearer ${empAToken}`);
    expect(myJobsAAfter.body.data.jobs.some((j: any) => j._id === jobId)).toBe(false);

    const blockedLog = await request(app)
      .post(`/api/v1/jobs/${jobId}/daily-log`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ workStatus: 'Worked', summary: 'Should be blocked' });
    expect(blockedLog.status).toBe(403);
  }, 20000);
});
