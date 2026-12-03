import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { connectDB, closeDB } from '../config/db.js';

describe('Missing Document Blocking Gate, Admin Email Approval & Live Team Board', () => {
  beforeAll(async () => {
    await connectDB();
  }, 30000);

  afterAll(async () => {
    await closeDB();
  });

  let adminToken = '';
  let empAToken = '';
  let empAId = '';
  let empBId = '';
  let clientId = '';
  let workMasterId = '';
  let jobId = '';
  let blockingReqId = '';

  const suffix = Date.now();
  const adminEmail = `ca.docadmin.${suffix}@testfirm.in`;
  const empAEmail = `doc.emp.a.${suffix}@testfirm.in`;
  const empBEmail = `doc.emp.b.${suffix}@testfirm.in`;
  const clientEmail = `client.${suffix}@acme.in`;

  it('sets up firm, two employees (one assigned, one free), client, and accepted job', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      organizationName: `DocFlow CA Firm ${suffix}`,
      name: 'CA Principal',
      email: adminEmail,
      password: 'Password123!',
    });
    expect(reg.status).toBe(201);
    adminToken = reg.body.data.token;

    const empARes = await request(app)
      .post('/api/v1/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Rohan Verma',
        email: empAEmail,
        mobile: '9876500001',
        designation: 'Senior Executive',
        department: 'Income Tax',
        status: 'active',
        createPortalAccount: true,
        portalPassword: 'Password123!',
        portalRole: 'Employee',
      });
    expect(empARes.status).toBe(201);
    empAId = empARes.body.data._id;

    const empBRes = await request(app)
      .post('/api/v1/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Neha Kulkarni',
        email: empBEmail,
        mobile: '9876500002',
        designation: 'Article Assistant',
        department: 'GST',
        status: 'active',
      });
    expect(empBRes.status).toBe(201);
    empBId = empBRes.body.data._id;

    const loginA = await request(app).post('/api/v1/auth/login').send({
      email: empAEmail,
      password: 'Password123!',
    });
    expect(loginA.status).toBe(200);
    empAToken = loginA.body.data.token;

    const clientRes = await request(app)
      .post('/api/v1/clients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Acme Traders Pvt Ltd',
        businessName: 'Acme Traders Pvt Ltd',
        clientType: 'Company',
        businessType: 'Private Limited',
        pan: `ABCDE${String(suffix).slice(-4)}F`,
        email: clientEmail,
        mobile: '9988776655',
      });
    expect(clientRes.status).toBe(201);
    clientId = clientRes.body.data._id;

    const jobRes = await request(app)
      .post('/api/v1/jobs/from-mapping')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        jobType: 'Others',
        jobTitle: 'ITR Filing FY 25-26',
        clientId,
        employeeIds: [empAId],
        isAssigned: true,
        priority: 'High',
      });
    expect(jobRes.status).toBe(201);
    jobId = jobRes.body.data._id;

    const acceptRes = await request(app)
      .patch(`/api/v1/jobs/${jobId}/respond`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ action: 'accept' });
    expect(acceptRes.status).toBe(200);
  });

  it('allows non-blocking missing doc without halting work, then blocks work & queues Admin email when blocking', async () => {
    // 1. Non-blocking missing doc WITH client email -> does NOT block work, still queues for Admin approval
    const nonBlockRes = await request(app)
      .post('/api/v1/document-requests')
      .set('Authorization', `Bearer ${empAToken}`)
      .send({
        jobId,
        documentName: 'Previous Year Ack Copy',
        reason: 'Helpful for cross-checking',
        canProceedWithoutDoc: true,
        wantsClientEmail: true,
        recipientEmail: clientEmail,
      });
    expect(nonBlockRes.status).toBe(201);
    expect(nonBlockRes.body.data.blocksWork).toBe(false);
    expect(nonBlockRes.body.data.emailStatus).toBe('Pending Admin Approval');
    expect(nonBlockRes.body.data.recipientEmail).toBe(clientEmail);

    // 2. Blocking missing doc + client email request -> must go to Admin first
    const blockRes = await request(app)
      .post('/api/v1/document-requests')
      .set('Authorization', `Bearer ${empAToken}`)
      .send({
        jobId,
        documentName: 'Bank Statement FY 25-26',
        reason: 'Cannot compute interest income without full bank statement',
        canProceedWithoutDoc: false,
        wantsClientEmail: true,
        recipientEmail: clientEmail,
      });
    expect(blockRes.status).toBe(201);
    expect(blockRes.body.data.blocksWork).toBe(true);
    expect(blockRes.body.data.emailStatus).toBe('Pending Admin Approval');
    expect(blockRes.body.data.recipientEmail).toBe(clientEmail);
    blockingReqId = blockRes.body.data._id;

    // 3. Employee CANNOT submit job while blocking doc is open
    const blockedSubmit = await request(app)
      .patch(`/api/v1/jobs/${jobId}/submit-completion`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ submissionRemarks: 'Trying to submit while blocked' });
    expect(blockedSubmit.status).toBe(400);
    expect(blockedSubmit.body.message).toContain('Bank Statement FY 25-26');
  });

  it('shows blocked & free employees accurately on Admin Live Team Board', async () => {
    const boardRes = await request(app)
      .get('/api/v1/employee-activity/live-board')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(boardRes.status).toBe(200);

    const { summary, roster } = boardRes.body.data;
    expect(summary.totalEmployees).toBe(2);
    expect(summary.blockedCount).toBe(1);
    expect(summary.freeCount).toBe(1);
    expect(summary.pendingDocApprovals).toBe(2);

    const empARow = roster.find((r: any) => r.employeeId === empAId);
    const empBRow = roster.find((r: any) => r.employeeId === empBId);
    expect(empARow.liveStatus).toBe('blocked');
    expect(empARow.jobs.length).toBe(1);
    expect(empARow.jobs[0].blockingDocs.length).toBe(1);
    expect(empBRow.liveStatus).toBe('free');
    expect(empBRow.jobs.length).toBe(0);
  });

  it('lets Admin edit email content, proceed & send to client, then resolve to unblock work', async () => {
    const customSubject = 'Urgent: Please share FY 25-26 Bank Statement - Acme Traders';
    const customBody = 'Dear Client, kindly send your complete FY 25-26 Bank Statement PDF today.';

    const sendRes = await request(app)
      .patch(`/api/v1/document-requests/${blockingReqId}/admin-send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        recipientEmail: clientEmail,
        emailSubject: customSubject,
        emailBody: customBody,
        adminRemarks: 'Edited tone and sent to client',
      });
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.data.request.emailStatus).toBe('Approved & Sent');
    expect(sendRes.body.data.request.emailSubject).toBe(customSubject);
    expect(sendRes.body.data.request.emailBody).toBe(customBody);

    // Mark received / resolved -> unblocks the job
    const resolveRes = await request(app)
      .patch(`/api/v1/document-requests/${blockingReqId}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.data.status).toBe('Resolved');

    // Live Team Board now shows Employee A as working (no longer blocked)
    const boardRes = await request(app)
      .get('/api/v1/employee-activity/live-board')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(boardRes.status).toBe(200);
    expect(boardRes.body.data.summary.blockedCount).toBe(0);
    expect(boardRes.body.data.summary.workingCount).toBe(1);
    expect(boardRes.body.data.summary.freeCount).toBe(1);

    // Employee can now submit the job for CA approval!
    const submitRes = await request(app)
      .patch(`/api/v1/jobs/${jobId}/submit-completion`)
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ submissionRemarks: 'Received statement and completed ITR computation' });
    expect(submitRes.status).toBe(200);
  });
});

