import { Router } from 'express';
import { authenticate, requireRole } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';

import * as authCtrl from '../controllers/authController.js';
import * as dashCtrl from '../controllers/dashboardController.js';
import * as taxGroupCtrl from '../controllers/taxGroupController.js';
import * as taxCtrl from '../controllers/taxMasterController.js';
import * as taxFilingCtrl from '../controllers/taxFilingController.js';
import * as workMasterCtrl from '../controllers/workMasterController.js';
import * as clientCtrl from '../controllers/clientMasterController.js';
import * as workAssignCtrl from '../controllers/workAssignmentController.js';
import * as tagCtrl from '../controllers/tagMasterController.js';
import * as jobCtrl from '../controllers/jobMasterController.js';
import * as clientWorkMapCtrl from '../controllers/clientWorkMappingController.js';
import * as empCtrl from '../controllers/employeeMasterController.js';
import * as mastersCtrl from '../controllers/mastersController.js';
import * as docCtrl from '../controllers/documentController.js';
import * as docReqCtrl from '../controllers/documentRequestController.js';
import * as paymentCtrl from '../controllers/paymentController.js';
import * as reportCtrl from '../controllers/reportController.js';
import * as notifCtrl from '../controllers/notificationController.js';
import * as searchCtrl from '../controllers/searchController.js';
import * as settingsCtrl from '../controllers/settingsController.js';

const router = Router();

// --- Auth Routes ---
router.post('/auth/login', authCtrl.login);
router.post('/auth/register', authCtrl.register);
router.get('/auth/employee-registration-options', authCtrl.getEmployeeRegistrationOptions);
router.post('/auth/register-employee', authCtrl.registerEmployee);
router.post('/auth/refresh', authCtrl.refreshToken);
router.post('/auth/logout', authCtrl.logout);
router.get('/auth/me', authenticate, authCtrl.getMe);

// --- Dashboard Routes ---
router.get('/dashboard/stats', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), dashCtrl.getDashboardStats);

// --- Tax Group Master Routes ---
router.get('/tax-groups', authenticate, taxGroupCtrl.getTaxGroups);
router.post('/tax-groups', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxGroupCtrl.createTaxGroup);
router.put('/tax-groups/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxGroupCtrl.updateTaxGroup);
router.delete('/tax-groups/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), taxGroupCtrl.deleteTaxGroup);

// --- Tax Master & Tax Rule Routes ---
router.get('/taxes', authenticate, taxCtrl.getTaxes);
router.get('/taxes/:id', authenticate, taxCtrl.getTaxById);
router.post('/taxes', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxCtrl.createTax);
router.put('/taxes/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxCtrl.updateTax);
router.patch('/taxes/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxCtrl.updateTax);
router.delete('/taxes/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), taxCtrl.deleteTax);

// --- Tax Filing Compliance Routes ---
router.get('/tax-filings', authenticate, taxFilingCtrl.getTaxFilings);
router.get('/tax-filings/:id', authenticate, taxFilingCtrl.getTaxFilingById);
router.post('/tax-filings', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxFilingCtrl.createTaxFiling);
router.patch('/tax-filings/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxFilingCtrl.updateTaxFiling);
router.patch('/tax-filings/:id/status', authenticate, taxFilingCtrl.updateFilingStatus);
router.patch('/tax-filings/:id/reconciliation', authenticate, taxFilingCtrl.updateReconciliation);
router.post('/tax-filings/:id/extend-deadline', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), taxFilingCtrl.extendDeadline);
router.delete('/tax-filings/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), taxFilingCtrl.deleteTaxFiling);

// --- Work Master Routes ---
router.get('/work-masters', authenticate, workMasterCtrl.getWorkMasters);
router.get('/work-masters/:id/assignments', authenticate, workMasterCtrl.getWorkMasterAssignments);
router.post('/work-masters/:id/assign', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), workMasterCtrl.assignWorkMasterToEmployee);
router.post('/work-masters', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), workMasterCtrl.createWorkMaster);
router.put('/work-masters/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), workMasterCtrl.updateWorkMaster);
router.delete('/work-masters/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), workMasterCtrl.deleteWorkMaster);

// --- Tag Master Routes ---
router.get('/tags', authenticate, tagCtrl.getTags);
router.post('/tags', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), tagCtrl.createTag);
router.put('/tags/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), tagCtrl.updateTag);
router.delete('/tags/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), tagCtrl.deleteTag);

// --- Client Routes ---
router.get('/clients', authenticate, clientCtrl.getClients);
router.get('/clients/export', authenticate, clientCtrl.exportClientsCSV);
router.get('/clients/:id', authenticate, clientCtrl.getClientById);
router.post('/clients', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientCtrl.createClient);
router.put('/clients/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientCtrl.updateClient);
router.patch('/clients/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientCtrl.updateClient);
router.delete('/clients/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), clientCtrl.deleteClient);

// --- Work Assignment Routes ---
router.get('/work-assignments', authenticate, workAssignCtrl.getWorkAssignments);
router.get('/work-assignments/:id', authenticate, workAssignCtrl.getWorkAssignmentById);
router.post('/work-assignments', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), workAssignCtrl.createWorkAssignment);
router.put('/work-assignments/:id', authenticate, workAssignCtrl.updateWorkAssignment);
router.patch('/work-assignments/:id/status', authenticate, workAssignCtrl.updateWorkStatus);
router.delete('/work-assignments/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), workAssignCtrl.deleteWorkAssignment);

// --- Client Work Mapping Routes ---
router.get('/client-work-mappings', authenticate, clientWorkMapCtrl.getClientWorkMappings);
router.post('/client-work-mappings', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientWorkMapCtrl.createClientWorkMapping);
router.put('/client-work-mappings/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientWorkMapCtrl.updateClientWorkMapping);
router.delete('/client-work-mappings/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), clientWorkMapCtrl.deleteClientWorkMapping);
router.post('/client-work-mappings/:id/convert-to-jobs', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientWorkMapCtrl.convertMappingToJobs);
router.post('/client-work-mappings/:id/request-documents', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), clientWorkMapCtrl.saveAndRequestDocuments);

// --- Job Master Routes (Doc Only users are restricted to Documents only) ---
const blockDocOnly = requireRole(['Super Admin', 'CA Admin', 'Manager', 'Employee', 'Viewer']);
router.get('/jobs/my-jobs', authenticate, blockDocOnly, jobCtrl.getMyJobs);
router.get('/jobs', authenticate, blockDocOnly, jobCtrl.getJobs);
router.get('/jobs/:id', authenticate, blockDocOnly, jobCtrl.getJobById);
router.post('/jobs', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.createJob);
router.post('/jobs/from-mapping', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.createJobFromMapping);
router.patch('/jobs/:id/toggle-assign', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.toggleJobAssignStatus);
router.patch('/jobs/:id/assign-employee', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.assignEmployeeToJob);
router.patch('/jobs/:id/respond', authenticate, blockDocOnly, jobCtrl.respondToJobAssignment);
router.post('/jobs/:id/daily-log', authenticate, blockDocOnly, jobCtrl.createJobDailyLog);
router.get('/jobs/:id/daily-logs', authenticate, blockDocOnly, jobCtrl.getJobDailyLogs);
router.patch('/jobs/:id/start', authenticate, blockDocOnly, jobCtrl.startJob);
router.patch('/jobs/:id/submit-completion', authenticate, blockDocOnly, jobCtrl.submitJobCompletion);
router.patch('/jobs/:id/review-accept', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.reviewAndAcceptJob);
router.patch('/jobs/:id/reopen-employee', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.reopenEmployeeAssignment);
router.patch('/jobs/:id/work-push', authenticate, blockDocOnly, jobCtrl.toggleWorkPushFlag);
router.post('/jobs/:id/switch-employee', authenticate, blockDocOnly, jobCtrl.switchJobEmployee);
router.post('/jobs/:id/revoke-employee', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.revokeEmployeeFromJob);
router.post('/jobs/:id/assign-doc-only', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.assignDocOnlyEmployee);
router.delete('/jobs/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), jobCtrl.deleteJob);

// --- Admin Team Activity & Employee Job Tracking Hub ---
router.get('/employee-activity/overview', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.getTeamActivityOverview);
router.get('/employee-activity/live-board', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), jobCtrl.getLiveTeamBoard);

// --- Missing Document & Client Email Approval Workflow ---
router.get('/document-requests', authenticate, docReqCtrl.getDocumentRequests);
router.post('/document-requests', authenticate, blockDocOnly, docReqCtrl.createDocumentRequest);
router.patch('/document-requests/:id/admin-send', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), docReqCtrl.approveAndSendDocumentRequest);
router.patch('/document-requests/:id/admin-reject', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), docReqCtrl.rejectDocumentRequest);
router.patch('/document-requests/:id/resolve', authenticate, blockDocOnly, docReqCtrl.resolveDocumentRequest);

// --- Employee Master Routes ---
router.get('/employees/categories', authenticate, empCtrl.getEmployeeCategories);
router.post('/employees/categories', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), empCtrl.createEmployeeCategory);
router.put('/employees/categories/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), empCtrl.updateEmployeeCategory);
router.delete('/employees/categories/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), empCtrl.deleteEmployeeCategory);

router.get('/employees/groups', authenticate, empCtrl.getEmployeeGroups);
router.post('/employees/groups', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), empCtrl.createEmployeeGroup);
router.put('/employees/groups/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), empCtrl.updateEmployeeGroup);
router.delete('/employees/groups/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), empCtrl.deleteEmployeeGroup);

router.get('/employees', authenticate, empCtrl.getEmployees);
router.post('/employees', authenticate, requireRole(['Super Admin', 'CA Admin']), empCtrl.createEmployee);
router.put('/employees/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), empCtrl.updateEmployee);
router.delete('/employees/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), empCtrl.deleteEmployee);
router.get('/employees/:id/works', authenticate, empCtrl.getEmployeeAssignedWorks);
router.post('/employees/:id/assign-work', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), empCtrl.assignWorkToEmployee);

// --- Other Masters (FY, Branch, Service, DocCategory) ---
router.get('/financial-years', authenticate, mastersCtrl.getFinancialYears);
router.post('/financial-years', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.createFinancialYear);
router.put('/financial-years/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.updateFinancialYear);
router.delete('/financial-years/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.deleteFinancialYear);
router.patch('/financial-years/:id/activate', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.setActiveFinancialYear);

router.get('/branches', authenticate, mastersCtrl.getBranches);
router.post('/branches', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.createBranch);
router.put('/branches/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.updateBranch);
router.delete('/branches/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.deleteBranch);

router.get('/services', authenticate, mastersCtrl.getServices);
router.post('/services', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), mastersCtrl.createService);
router.put('/services/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), mastersCtrl.updateService);
router.delete('/services/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.deleteService);

router.get('/document-categories', authenticate, mastersCtrl.getDocumentCategories);
router.post('/document-categories', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager', 'Doc Only']), mastersCtrl.createDocumentCategory);
router.put('/document-categories/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), mastersCtrl.updateDocumentCategory);
router.delete('/document-categories/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), mastersCtrl.deleteDocumentCategory);

// --- Documents ---
router.get('/documents', authenticate, docCtrl.getDocuments);
router.post('/documents/upload', authenticate, upload.single('file'), docCtrl.uploadDocument);
router.put('/documents/:id', authenticate, upload.single('file'), docCtrl.updateDocument);
router.post('/documents/:id/request-email', authenticate, docCtrl.requestDocumentEmail);
router.get('/documents/:id/download', authenticate, docCtrl.downloadDocument);
router.delete('/documents/:id', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), docCtrl.deleteDocument);

// --- Payments ---
router.get('/payments', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), paymentCtrl.getPayments);
router.post('/payments', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), paymentCtrl.createPayment);
router.put('/payments/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), paymentCtrl.updatePayment);
router.delete('/payments/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), paymentCtrl.deletePayment);

// --- Reports ---
router.get('/reports/overview', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), reportCtrl.getReportsOverview);

// --- Notifications ---
router.get('/notifications', authenticate, notifCtrl.getNotifications);
router.patch('/notifications/:id/read', authenticate, notifCtrl.markAsRead);
router.post('/notifications/mark-all-read', authenticate, notifCtrl.markAllAsRead);

// --- Global Search ---
router.get('/search', authenticate, searchCtrl.globalSearch);

// --- Settings & Users ---
router.get('/settings/general', authenticate, requireRole(['Super Admin', 'CA Admin', 'Manager']), settingsCtrl.getGeneralSettings);
router.put('/settings/general', authenticate, requireRole(['Super Admin', 'CA Admin']), settingsCtrl.updateGeneralSettings);
router.get('/settings/users', authenticate, requireRole(['Super Admin', 'CA Admin']), settingsCtrl.getUsers);
router.post('/settings/users', authenticate, requireRole(['Super Admin', 'CA Admin']), settingsCtrl.createUser);
router.patch('/settings/users/:id', authenticate, requireRole(['Super Admin', 'CA Admin']), settingsCtrl.updateUserRole);

export default router;
