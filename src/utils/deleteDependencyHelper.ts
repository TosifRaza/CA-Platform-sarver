import {
  WorkMaster,
  ClientWorkMapping,
  JobMaster,
  WorkAssignment,
  TaxFiling,
} from '../models/prismaModels.js';
import { TaxMaster } from '../models/TaxMaster.js';

export interface DeleteOrderStep {
  step: number;
  module: string;
  action: string;
  items: string[];
  isFinalTarget?: boolean;
}

const extractIds = (single: any, list: any): string[] => {
  const out: string[] = [];
  if (Array.isArray(list)) {
    for (const v of list) {
      if (v) out.push(String(typeof v === 'object' ? v._id || v.id : v));
    }
  }
  if (single) {
    out.push(String(typeof single === 'object' ? single._id || single.id : single));
  }
  return Array.from(new Set(out));
};

const summarizeItems = (items: string[], max = 4): string[] => {
  const unique = Array.from(new Set(items.filter(Boolean)));
  if (unique.length <= max) return unique;
  return [...unique.slice(0, max), `+${unique.length - max} more`];
};

const formatBlockerResponse = (
  targetType: string,
  targetLabel: string,
  targetModule: string,
  rawSteps: Omit<DeleteOrderStep, 'step'>[]
): { message: string; deleteOrder: DeleteOrderStep[] } => {
  const finalStep: Omit<DeleteOrderStep, 'step'> = {
    module: targetModule,
    action: `Finally, delete ${targetType} "${targetLabel}"`,
    items: [targetLabel],
    isFinalTarget: true,
  };

  const deleteOrder: DeleteOrderStep[] = [...rawSteps, finalStep].map((s, idx) => ({
    ...s,
    step: idx + 1,
  }));

  const lines = deleteOrder.map((s) =>
    s.isFinalTarget
      ? `${s.step}. ${s.module}: ${s.action}`
      : `${s.step}. ${s.module} - ${s.action}${s.items.length > 0 ? ` (${s.items.join(', ')})` : ''}`
  );

  return {
    message: `Cannot delete ${targetType} "${targetLabel}". Delete in this order:\n${lines.join('\n')}`,
    deleteOrder,
  };
};

const collectDownstreamFromWorks = async (
  organizationId: string,
  workIds: string[]
): Promise<{
  linkedJobs: any[];
  linkedMappings: any[];
  linkedAssignmentsCount: number;
}> => {
  if (workIds.length === 0) {
    return { linkedJobs: [], linkedMappings: [], linkedAssignmentsCount: 0 };
  }
  const workIdSet = new Set(workIds.map(String));

  const [allMappings, allJobs, linkedAssignmentsCount] = await Promise.all([
    ClientWorkMapping.find({ organizationId }),
    JobMaster.find({ organizationId }),
    WorkAssignment.countDocuments({
      organizationId,
      workMasterId: { $in: workIds },
      status: { $ne: 'Cancelled' },
    }),
  ]);

  const linkedMappings = (allMappings as any[]).filter(
    (m) =>
      Array.isArray(m.workMasterIds) &&
      m.workMasterIds.map(String).some((wid: string) => workIdSet.has(wid))
  );
  const mappingIdSet = new Set(linkedMappings.map((m: any) => String(m._id || m.id)));

  const linkedJobs = (allJobs as any[]).filter((j) => {
    const jobWorkIds = extractIds(j.workMasterId, j.workMasterIds);
    const matchesWork = jobWorkIds.some((wid) => workIdSet.has(wid));
    const jobMappingId = j.clientWorkMappingId
      ? String(
          typeof j.clientWorkMappingId === 'object'
            ? j.clientWorkMappingId._id || j.clientWorkMappingId.id
            : j.clientWorkMappingId
        )
      : '';
    return matchesWork || (jobMappingId && mappingIdSet.has(jobMappingId));
  });

  return { linkedJobs, linkedMappings, linkedAssignmentsCount };
};

export const buildClientWorkMappingDeleteBlocker = async (
  organizationId: string,
  mapping: { _id?: any; id?: any; mappingCode?: string }
) => {
  const id = String(mapping._id || mapping.id);
  const linkedJobs = await JobMaster.find({ organizationId, clientWorkMappingId: id });
  if (!linkedJobs || linkedJobs.length === 0) return null;

  const jobLabels = summarizeItems(
    (linkedJobs as any[]).map((j) => j.jobCode || j.jobTitle || 'Job')
  );
  return formatBlockerResponse(
    'Client Work Mapping',
    mapping.mappingCode || 'Mapping',
    'Client Work Mapping',
    [
      {
        module: 'Job Master',
        action: `Delete ${linkedJobs.length} linked job(s)`,
        items: jobLabels,
      },
    ]
  );
};

export const buildWorkMasterDeleteBlocker = async (
  organizationId: string,
  work: { _id?: any; id?: any; workName: string }
) => {
  const id = String(work._id || work.id);
  const { linkedJobs, linkedMappings, linkedAssignmentsCount } =
    await collectDownstreamFromWorks(organizationId, [id]);

  if (linkedJobs.length === 0 && linkedMappings.length === 0 && linkedAssignmentsCount === 0) {
    return null;
  }

  const steps: Omit<DeleteOrderStep, 'step'>[] = [];
  if (linkedJobs.length > 0) {
    steps.push({
      module: 'Job Master',
      action: `Delete ${linkedJobs.length} linked job(s)`,
      items: summarizeItems(linkedJobs.map((j: any) => j.jobCode || j.jobTitle || 'Job')),
    });
  }
  if (linkedAssignmentsCount > 0) {
    steps.push({
      module: 'Work Assignments',
      action: `Remove ${linkedAssignmentsCount} active work assignment(s)`,
      items: [],
    });
  }
  if (linkedMappings.length > 0) {
    steps.push({
      module: 'Client Work Mapping',
      action: `Delete ${linkedMappings.length} linked mapping(s)`,
      items: summarizeItems(linkedMappings.map((m: any) => m.mappingCode || 'Mapping')),
    });
  }

  return formatBlockerResponse('Work', work.workName, 'Work Master', steps);
};

export const buildTaxMasterDeleteBlocker = async (
  organizationId: string,
  tax: { _id?: any; id?: any; taxName: string }
) => {
  const id = String(tax._id || tax.id);
  const [linkedWorks, linkedFilingsCount] = await Promise.all([
    WorkMaster.find({ organizationId, taxId: id }),
    TaxFiling.countDocuments({ organizationId, taxRuleId: id }),
  ]);

  if (linkedWorks.length === 0 && linkedFilingsCount === 0) {
    return null;
  }

  const workIds = (linkedWorks as any[]).map((w) => String(w._id || w.id));
  const { linkedJobs, linkedMappings, linkedAssignmentsCount } =
    await collectDownstreamFromWorks(organizationId, workIds);

  const steps: Omit<DeleteOrderStep, 'step'>[] = [];
  if (linkedJobs.length > 0) {
    steps.push({
      module: 'Job Master',
      action: `Delete ${linkedJobs.length} linked job(s)`,
      items: summarizeItems(linkedJobs.map((j: any) => j.jobCode || j.jobTitle || 'Job')),
    });
  }
  if (linkedAssignmentsCount > 0) {
    steps.push({
      module: 'Work Assignments',
      action: `Remove ${linkedAssignmentsCount} active work assignment(s)`,
      items: [],
    });
  }
  if (linkedMappings.length > 0) {
    steps.push({
      module: 'Client Work Mapping',
      action: `Delete ${linkedMappings.length} linked mapping(s)`,
      items: summarizeItems(linkedMappings.map((m: any) => m.mappingCode || 'Mapping')),
    });
  }
  if (linkedFilingsCount > 0) {
    steps.push({
      module: 'Tax Filings',
      action: `Delete ${linkedFilingsCount} linked tax filing(s)`,
      items: [],
    });
  }
  if (linkedWorks.length > 0) {
    steps.push({
      module: 'Work Master',
      action: `Delete ${linkedWorks.length} linked work template(s)`,
      items: summarizeItems((linkedWorks as any[]).map((w) => w.workName || 'Work')),
    });
  }

  return formatBlockerResponse('Tax', tax.taxName, 'Tax Master', steps);
};

export const buildTaxGroupDeleteBlocker = async (
  organizationId: string,
  group: { groupName: string; groupCode?: string }
) => {
  const linkedTaxes = await TaxMaster.find({
    organizationId,
    $or: [{ taxGroup: group.groupName }, { taxGroup: group.groupCode }],
  });

  if (!linkedTaxes || linkedTaxes.length === 0) {
    return null;
  }

  const taxIds = (linkedTaxes as any[]).map((t) => String(t._id || t.id));
  const [linkedWorks, linkedFilingsCount] = await Promise.all([
    WorkMaster.find({ organizationId, taxId: { $in: taxIds } }),
    TaxFiling.countDocuments({ organizationId, taxRuleId: { $in: taxIds } }),
  ]);

  const workIds = (linkedWorks as any[]).map((w) => String(w._id || w.id));
  const { linkedJobs, linkedMappings, linkedAssignmentsCount } =
    await collectDownstreamFromWorks(organizationId, workIds);

  const steps: Omit<DeleteOrderStep, 'step'>[] = [];
  if (linkedJobs.length > 0) {
    steps.push({
      module: 'Job Master',
      action: `Delete ${linkedJobs.length} linked job(s)`,
      items: summarizeItems(linkedJobs.map((j: any) => j.jobCode || j.jobTitle || 'Job')),
    });
  }
  if (linkedAssignmentsCount > 0) {
    steps.push({
      module: 'Work Assignments',
      action: `Remove ${linkedAssignmentsCount} active work assignment(s)`,
      items: [],
    });
  }
  if (linkedMappings.length > 0) {
    steps.push({
      module: 'Client Work Mapping',
      action: `Delete ${linkedMappings.length} linked mapping(s)`,
      items: summarizeItems(linkedMappings.map((m: any) => m.mappingCode || 'Mapping')),
    });
  }
  if (linkedFilingsCount > 0) {
    steps.push({
      module: 'Tax Filings',
      action: `Delete ${linkedFilingsCount} linked tax filing(s)`,
      items: [],
    });
  }
  if (linkedWorks.length > 0) {
    steps.push({
      module: 'Work Master',
      action: `Delete ${linkedWorks.length} linked work template(s)`,
      items: summarizeItems((linkedWorks as any[]).map((w) => w.workName || 'Work')),
    });
  }
  steps.push({
    module: 'Tax Master',
    action: `Delete ${linkedTaxes.length} linked tax(es)`,
    items: summarizeItems((linkedTaxes as any[]).map((t) => t.taxName || 'Tax')),
  });

  return formatBlockerResponse('Tax Group', group.groupName, 'Tax Group Master', steps);
};

