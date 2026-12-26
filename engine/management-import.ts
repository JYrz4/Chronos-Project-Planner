import { IMPORT_FIELDS, type ImportField, type ReviewEdit, type ReviewRow } from './document-import.js';
import { readMoney } from './management-economics.js';
import { COST_TYPES, EXECUTION_STATES, type CostType, type ExecutionEntry, type ExecutionState } from './management-types.js';
import { ProjectClock } from './professional-calendar.js';
import { buildMinuteDocumentProject } from './professional-import.js';
import { readDuration } from './professional-input.js';
import { normalizeHeader } from './tabular.js';
import type { ChronosProject } from './types.js';
import { validateProjectPayload } from './validation.js';

type Values = Partial<Record<ImportField, string>>;
const numeric = (value: string) => value ? Number(value.replace(/%$/, '').replace(',', '.')) : NaN;
const acceptedFields = {
  presupuesto: ['code', 'budget', 'fixedCost', 'notes'],
  tarifa: ['resource', 'eventAt', 'rate', 'notes'],
  horas: ['code', 'eventAt', 'hoursWorked', 'resource', 'notes'],
  gasto: ['code', 'eventAt', 'actualCost', 'costType', 'resource', 'notes'],
  avance: ['code', 'eventAt', 'progress', 'executionState', 'actualStart', 'actualFinish', 'notes'],
  riesgo: ['code', 'notes', 'probability', 'impact', 'owner'],
  incidencia: ['code', 'notes', 'severity', 'owner', 'eventAt', 'actualCost', 'duration'],
  entregable: ['code', 'deliverable', 'acceptance', 'requirement', 'notes'],
} as const;

export function buildManagedDocumentProject(base: ChronosProject, rows: ReviewRow[], edits: Readonly<Record<string, ReviewEdit>>,
  fragments: readonly string[] = []): { project: ChronosProject; warnings: string[] } | { errors: string[] } {
  const selected = rows.filter((row) => edits[row.id]?.include ?? true);
  const ledger = selected.filter((item) => item.management);
  const planRows = selected.filter((item) => !item.management);
  if (!ledger.length) return buildMinuteDocumentProject(base, rows, edits, fragments);
  if (!base.management || !base.professionalPlan) return { errors: ['Activa gestión, moneda y fecha de estado en el proyecto por minutos antes de incorporar registros.'] };
  const built = planRows.length ? buildMinuteDocumentProject(base, planRows, edits, fragments) :
    { project: { ...base, description: [base.description, ...fragments].filter(Boolean).join('\n\n') }, warnings: [] };
  if ('errors' in built) return built;
  const plan = built.project.professionalPlan!;
  const data = structuredClone(base.management);
  const clock = new ProjectClock(plan.timeZone);
  const normalize = (value: string) => value.trim().toLowerCase();
  const taskIds = new Map<string, string>();
  const matches = new Map<string, string | null>();
  for (const task of plan.tasks) {
    if (task.code) taskIds.set(normalize(task.code), task.id);
    taskIds.set(normalize(task.id), task.id);
    const title = normalize(task.title);
    matches.set(title, matches.has(title) ? null : task.id);
  }
  const resourceIds = new Map<string, string | null>();
  for (const resource of plan.resources) {
    const name = normalize(resource.name);
    resourceIds.set(name, resourceIds.has(name) ? null : resource.id);
  }
  const execution = new Map(data.execution.map((item) => [item.id, item]));
  const risks = new Set(data.risks.map((item) => item.id));
  const issues = new Set(data.issues.map((item) => item.id));
  const details = new Map(data.details.map((item) => [item.taskId, item]));
  const budgets = new Map(data.budgets.map((item) => [item.taskId, item]));
  const rates = new Map(data.rates.map((item) => [JSON.stringify([item.resourceId, item.from]), item]));
  const imported = new Set<string>();
  const errors: string[] = [];
  const warnings = [...built.warnings];
  const recordedAt = new Date().toISOString();
  for (const row of ledger) {
    const values: Values = { ...row.initial, ...edits[row.id]?.values };
    const location = row.sources.at(-1) ?? row.id;
    try {
      for (const field of row.fields) if (values[field] === undefined) throw new Error(`Revise «${IMPORT_FIELDS[field]}».`);
      const get = (field: ImportField) => values[field]?.trim() ?? '';
      const key = normalize(get('recordKey'));
      if (!key || key.length > 85 || imported.has(key)) throw new Error('El registro requiere un identificador único de hasta 85 caracteres.');
      imported.add(key);
      const id = `documento-${key}`;
      const type = normalizeHeader(get('recordType')) as keyof typeof acceptedFields;
      if (!Object.hasOwn(acceptedFields, type)) throw new Error('Tipo de registro desconocido.');
      const extra = row.fields.find((field) => get(field) && field !== 'recordType' && field !== 'recordKey' &&
        !(acceptedFields[type] as readonly string[]).includes(field));
      if (extra) throw new Error(`El campo «${IMPORT_FIELDS[extra]}» no corresponde al tipo ${type}.`);
      const code = normalize(get('code'));
      const taskId = code ? taskIds.get(code) ?? matches.get(code) : null;
      const resource = get('resource') ? resourceIds.get(normalize(get('resource'))) : null;
      if ((code && !taskId) || (get('resource') && !resource)) throw new Error('El código, tarea o recurso debe identificar una entrada inequívoca.');
      const referenced = row.fields.flatMap((field) => {
        if (!get(field)) return [];
        return [`${IMPORT_FIELDS[field]} · ${row.options[field]?.filter((item) => item.value === get(field)).map((item) => item.source).join(' / ') || 'Revisión manual'}`];
      });
      const source = [location, ...referenced, get('notes')].filter(Boolean).join('\n');
      if (source.length > 2000) throw new Error('Las referencias son demasiado extensas. Divide las fuentes.');
      const point = (field: ImportField) => clock.parseLocal(get(field).replace(' ', 'T'));
      const value = (field: ImportField) => get(field) ? readMoney(get(field), data.currency) : null;
      if (type !== 'tarifa' && type !== 'riesgo' && type !== 'incidencia' && !taskId) throw new Error('Indique el código o nombre inequívoco de la tarea.');
      switch (type) {
        case 'presupuesto': {
          const entry = { taskId: taskId!, total: value('budget'), fixed: value('fixedCost'), source };
          if (entry.total === null && entry.fixed === null) throw new Error('Indique presupuesto o coste fijo.');
          const previous = budgets.get(taskId!);
          if (previous && (previous.total !== entry.total || previous.fixed !== entry.fixed)) throw new Error('Contradicción con el presupuesto existente.');
          if (!previous) { data.budgets.push(entry); budgets.set(taskId!, entry); }
          break;
        }
        case 'tarifa': {
          if (!resource) throw new Error('Indique el recurso de la tarifa.');
          const from = point('eventAt');
          const entry = { resourceId: resource, from, amount: readMoney(get('rate'), data.currency), source };
          const key = JSON.stringify([resource, from]);
          const previous = rates.get(key);
          if (previous && previous.amount !== entry.amount) throw new Error('Contradicción con la tarifa del mismo periodo.');
          if (!previous) { data.rates.push(entry); rates.set(key, entry); }
          break;
        }
        case 'horas':
        case 'gasto':
        case 'avance': {
          const common = { id, taskId: taskId!, at: point('eventAt'), recordedAt, replaces: null, source };
          let entry: ExecutionEntry;
          if (type === 'horas') {
            entry = { ...common, kind: 'work', minutes: readDuration(get('hoursWorked'), 'working', plan, 'h'), resourceId: resource ?? null };
          } else if (type === 'gasto') {
            const costType = normalizeHeader(get('costType')) as CostType;
            if (!COST_TYPES.includes(costType)) throw new Error('Indique la clase de gasto: work, fixed, equipment, facility, material o service.');
            entry = { ...common, kind: 'cost', amount: readMoney(get('actualCost'), data.currency), costType,
              resourceId: resource ?? null, commitmentId: null };
          } else {
            const state = normalizeHeader(get('executionState')) as ExecutionState;
            if (!EXECUTION_STATES.includes(state)) throw new Error('Indique estado: pending, active, blocked o done.');
            const physical = numeric(get('progress')) * 100;
            if (!Number.isFinite(physical) || Math.abs(physical - Math.round(physical)) > 1e-8) throw new Error('Revise el porcentaje de avance.');
            entry = { ...common, kind: 'progress', physical: Math.round(physical), state,
              actualStart: get('actualStart') ? point('actualStart') : null, actualFinish: get('actualFinish') ? point('actualFinish') : null };
          }
          const previous = execution.get(id);
          if (previous) {
            const minimal = ({ recordedAt: _observed, source: _source, ...rest }: ExecutionEntry) => rest;
            if (JSON.stringify(minimal(previous)) !== JSON.stringify(minimal(entry))) throw new Error('El identificador ya existe con datos diferentes.');
            warnings.push(`El registro ${key} ya estaba incorporado.`);
          } else { data.execution.push(entry); execution.set(id, entry); }
          break;
        }
        case 'riesgo':
          if (risks.has(id)) throw new Error('El riesgo ya existe. Omita la fila repetida.');
          data.risks.push({ id, description: get('notes'), category: '', probability: numeric(get('probability')),
            impact: numeric(get('impact')), owner: get('owner'), prevention: '', contingency: '', reviewAt: null, state: 'open',
            taskIds: taskId ? [taskId] : [], source });
          risks.add(id);
          break;
        case 'incidencia':
          if (issues.has(id)) throw new Error('La incidencia ya existe. Omita la fila repetida.');
          data.issues.push({ id, description: get('notes'), at: point('eventAt'), owner: get('owner'), severity: numeric(get('severity')),
            delay: get('duration') ? readDuration(get('duration'), 'working', plan, 'h') : null, cost: value('actualCost'),
            action: '', state: 'open', taskIds: taskId ? [taskId] : [], source });
          issues.add(id);
          break;
        case 'entregable': {
          const item = details.get(taskId!) ?? { taskId: taskId!, notes: '', checklist: [], deliverables: [] };
          if (item.deliverables.some((item) => item.id === id)) throw new Error('El entregable ya existe. Omita la fila repetida.');
          item.deliverables.push({ id, title: get('deliverable'), criteria: [get('acceptance'), get('requirement')].filter(Boolean).join('\n'),
            accepted: false, source });
          if (!details.has(taskId!)) { details.set(taskId!, item); data.details.push(item); }
          break;
        }
      }
    } catch (error) { errors.push(`${location}: ${error instanceof Error ? error.message : 'Registro no válido.'}`); }
  }
  if (errors.length) return { errors };
  const checked = validateProjectPayload({ ...built.project, management: data });
  return checked.ok ? { project: checked.project, warnings } : { errors: checked.errors };
}
