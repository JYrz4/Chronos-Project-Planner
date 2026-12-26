import { Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { calculatePlanCosts, captureEconomicBaseline, decimalPlaces, earnedValue, effectiveExecution, isCurrency, observations, projectEconomics, readMoney, type Evm } from '../../../engine/management-economics.js';
import { blankScenario, comparisonSnapshot, makeScenario, previewIssueEffect, previewRemaining, simulateEvent } from '../../../engine/management-planning.js';
import { newManagement, type ChangeRequest, type CostType, type ExecutionEntry, type ExecutionState, type Issue, type Management, type Risk, type TaskDetails } from '../../../engine/management-types.js';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import { readDuration } from '../../../engine/professional-input.js';
import { scheduleProfessional } from '../../../engine/professional-scheduler.js';
import { emptyMinuteTask, type MinuteTask } from '../../../engine/professional-types.js';
import type { ChronosProject, DependencyType } from '../../../engine/types.js';
import { EconomicSeriesComponent } from '../components/economic-series.component';
import { WorkspaceStore } from '../services/workspace.store';

type Pane = 'follow' | 'economy' | 'register' | 'simulation';
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const PAGE = 24;
const number = (input: string) => input ? Number(input.replace(',', '.')) : NaN;
type Assessment = { base: ChronosProject; next: ChronosProject; operation: string };
const taskStates: Array<{ value: ExecutionState; label: string }> = [
  { value: 'pending', label: 'Pendiente' }, { value: 'active', label: 'En curso' },
  { value: 'blocked', label: 'Bloqueada' }, { value: 'done', label: 'Terminada' },
];

@Component({
  standalone: true,
  imports: [RouterLink, EconomicSeriesComponent],
  templateUrl: './management.page.html',
  styleUrl: './management.page.css',
})
export class ManagementPage {
  readonly store = inject(WorkspaceStore);
  private readonly router = inject(Router);
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  readonly newScenario = computed(() => this.query()?.get('nuevoEscenario') === '1');
  readonly active = this.store.activeProject;
  readonly data = computed(() => this.active()?.management);
  readonly plan = computed(() => this.active()?.professionalPlan);
  readonly clock = computed(() => new ProjectClock(this.plan()?.timeZone ?? 'Europe/Madrid'));
  readonly dateOfState = computed(() => this.data()?.statusAt ?? this.schedule()?.start ?? 0);
  readonly defaultScenarioStart = new Date().toISOString().slice(0, 10) + 'T08:00';
  readonly schedule = computed(() => this.plan() ? scheduleProfessional(this.plan()!) : null);
  readonly currency = computed(() => this.data()?.currency);
  readonly budgets = computed(() => this.data()?.budgets);
  readonly rates = computed(() => this.data()?.rates);
  readonly planCosts = computed(() => this.plan() && this.currency()
    ? calculatePlanCosts(this.plan()!, { currency: this.currency()!, budgets: this.budgets()!, rates: this.rates()! }, this.schedule()!) : []);
  readonly report = computed(() => this.plan() && this.data() && this.schedule()
    ? projectEconomics(this.plan()!, this.data()!, this.schedule()!, this.dateOfState(), this.planCosts()) : null);
  readonly taskById = computed(() => new Map(this.plan()?.tasks.map((item) => [item.id, item])));
  readonly resources = computed(() => new Map(this.plan()?.resources.map((item) => [item.id, item.name])));
  readonly task = computed(() => {
    const id = this.store.selectedTaskId();
    return id && !this.parents().has(id) ? this.taskById().get(id) : undefined;
  });
  readonly details = computed(() => this.data()?.details.find((item) => item.taskId === this.task()?.id));
  readonly parents = computed(() => new Set(this.plan()?.tasks.map(({ parentId }) => parentId)));
  readonly leaves = computed(() => this.plan()?.tasks.filter(({ id }) => !this.parents().has(id)) ?? []);
  readonly pane = signal<Pane>('follow');
  readonly layout = signal('table');
  readonly owner = signal('');
  readonly taskFilter = signal('');
  readonly page = signal(0);
  readonly historyPage = signal(0);
  readonly registerPage = signal(0);
  readonly pageSize = PAGE;
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly curveOpen = signal(false);
  readonly action = signal('absence');
  readonly correction = signal<ExecutionEntry | null>(null);
  readonly remaining = signal<{ assessment: Assessment | null; issues: string[] } | null>(null);
  readonly forecastDifferences = computed(() => {
    const dates = this.schedule()?.byTask;
    return this.remaining()?.assessment?.next.management?.forecast?.entries.flatMap((entry) => {
      const previous = dates?.get(entry.taskId);
      return previous && previous.end !== entry.end ? [{ taskId: entry.taskId, before: previous.end, after: entry.end }] : [];
    }) ?? [];
  });
  readonly simulation = signal<Assessment | null>(null);
  readonly issueReview = signal<{ assessment: Assessment; issue: Issue; finish: number } | null>(null);
  private readonly formatters = new Map<string, Intl.NumberFormat>();
  private creation: { key: string; project: ChronosProject } | null = null;
  readonly states = taskStates;
  readonly costTypes = [['work', 'Trabajo'], ['fixed', 'Fijo'], ['equipment', 'Equipo'], ['facility', 'Instalaciones'],
    ['material', 'Material'], ['service', 'Servicio externo']] as const;
  readonly metricKeys: Array<{ key: keyof Omit<Evm, 'rows'>; name: string; help: string }> = [
    { key: 'bac', name: 'BAC', help: 'Presupuesto al finalizar según la línea base.' },
    { key: 'pv', name: 'PV', help: 'Presupuesto previsto hasta la fecha de estado.' },
    { key: 'ev', name: 'EV', help: 'Presupuesto ganado según el avance físico registrado.' },
    { key: 'ac', name: 'AC', help: 'Coste registrado para el alcance de la línea base.' },
    { key: 'sv', name: 'SV', help: 'Diferencia monetaria EV − PV.' },
    { key: 'cv', name: 'CV', help: 'Diferencia EV − AC.' },
    { key: 'spi', name: 'SPI', help: 'Rendimiento del cronograma, EV / PV.' },
    { key: 'cpi', name: 'CPI', help: 'Rendimiento de costes, EV / AC.' },
    { key: 'eac', name: 'EAC', help: 'Estimación al finalizar si se mantiene la eficiencia económica.' },
    { key: 'etc', name: 'ETC', help: 'Coste estimado pendiente EAC − AC.' },
    { key: 'vac', name: 'VAC', help: 'Diferencia esperada BAC − EAC.' },
  ];
  readonly actions = [['absence', 'Ausencia'], ['breakdown', 'Fallo de equipo'], ['delay', 'Retraso de proveedor'],
    ['cost', 'Cambio de tarifa'], ['scope', 'Añadir alcance'], ['deadline', 'Cambiar fecha límite'], ['dependency', 'Cambiar dependencia'],
    ['resource', 'Cambiar asignación'], ['duration', 'Variar duración'], ['completion', 'Finalización anticipada']] as const;
  readonly owners = computed(() => [...new Set(this.plan()?.tasks.map((item) => item.owner).filter(Boolean))].sort());
  readonly rows = computed(() => {
    const outcome = this.schedule();
    const report = this.report();
    const forecast = new Map(this.data()?.forecast?.entries.map((item) => [item.taskId, item]));
    const baseline = new Map(report?.baseline?.entries.map((item) => [item.taskId, item]));
    const search = this.taskFilter().toLowerCase().trim();
    const owner = this.owner();
    const status = this.dateOfState();
    return this.leaves().filter((task) => (!owner || task.owner === owner) && task.title.toLowerCase().includes(search)).map((task) => {
      const timing = outcome?.byTask.get(task.id);
      const observed = report?.observed.get(task.id);
      const finish = forecast.get(task.id)?.end ?? timing?.end;
      const actual = observed?.progress;
      return { task, timing, observed, actual, finish, baseline: baseline.get(task.id), forecast: forecast.get(task.id),
        overdue: (task.deadline ?? finish ?? Infinity) < status && actual?.state !== 'done' };
    }).sort((a, b) => (a.finish ?? Infinity) - (b.finish ?? Infinity) || b.task.priority - a.task.priority);
  });
  readonly pageRows = computed(() => this.rows().slice(this.page(), this.page() + PAGE));
  readonly addedNames = computed(() => this.report()?.added.slice(0, PAGE).map((id) => this.label(id)).join(', '));
  readonly registerCount = computed(() => Math.max(this.data()?.risks.length ?? 0, this.data()?.issues.length ?? 0, this.data()?.changes.length ?? 0));
  readonly milestones = computed(() => this.rows().filter(({ timing, actual }) => timing && timing.start === timing.end &&
    timing.end >= this.dateOfState() && actual?.state !== 'done').slice(0, 5));
  readonly overdue = computed(() => this.rows().filter((row) => row.overdue).length);
  readonly taskEntries = computed(() => {
    const entries = this.data()?.execution ?? [];
    const task = this.task();
    const replaced = new Set(entries.map(({ replaces }) => replaces));
    return entries.filter((entry) => entry.taskId === task?.id).map((entry) => ({ entry, corrected: replaced.has(entry.id) })).reverse();
  });
  readonly scenarioSummary = computed(() => this.data()?.scenario && this.plan() ? comparisonSnapshot(this.plan()!, this.data()!, this.schedule()!) : null);
  readonly milestoneDifferences = computed(() => {
    const previous = new Map(this.data()?.scenario?.origin?.summary.milestones.map((item) => [item.taskId, item]));
    const current = new Map(this.scenarioSummary()?.milestones.map((item) => [item.taskId, item]));
    return [...new Set([...previous.keys(), ...current.keys()])].flatMap((key) => {
      const before = previous.get(key);
      const after = current.get(key);
      return before?.at !== after?.at ? [{ key, name: after?.name ?? before?.name, from: before?.at, to: after?.at }] : [];
    });
  });
  readonly proposedSummary = computed(() => {
    const proposed = this.simulation()?.next;
    return proposed ? comparisonSnapshot(proposed.professionalPlan!, proposed.management!) : null;
  });
  readonly compared = signal<string[]>([]);
  readonly otherScenarios = computed(() => this.store.projects().filter((item) =>
    item.id !== this.active()?.id && item.management?.scenario?.origin?.projectId === (this.data()?.scenario?.origin?.projectId ?? this.active()?.id)));
  readonly comparisons = computed(() => this.otherScenarios().filter((p) => this.compared().includes(p.id)).slice(0, 3).map((p) => ({
    name: p.name, summary: comparisonSnapshot(p.professionalPlan!, p.management!), zone: p.professionalPlan!.timeZone,
  })));
  readonly series = computed(() => {
    const data = this.data();
    const base = this.report()?.baseline;
    if (!this.curveOpen() || !data || !base || !base.entries.length) return [];
    const start = scheduleProfessional(base.plan).start;
    const finish = base.entries.reduce((last, item) => Math.max(last, item.end), start);
    const events = effectiveExecution(data.execution, data.statusAt);
    const dates = new Set(events.filter((entry) => entry.kind === 'cost' || entry.kind === 'progress').map((entry) => entry.at));
    const observationsAt = [...dates].sort((a, b) => a - b).slice(-12);
    const points = [...new Set([...Array.from({ length: 9 }, (_, i) => Math.round(start + (finish - start) * i / 8)), ...observationsAt])].sort((a, b) => a - b);
    return points.map((at) => {
      const evm = earnedValue(base, dates.has(at) ? observations(data.execution, at) : new Map(), at);
      return { at, pv: evm.pv, ev: dates.has(at) ? evm.ev : null, ac: dates.has(at) ? evm.ac : null };
    });
  });
  readonly seriesMax = computed(() => Math.max(1, ...this.series().flatMap(({ pv, ev, ac }) => [pv ?? 0, ev ?? 0, ac ?? 0])));
  readonly economicProjection = computed(() => {
    const report = this.report()?.evm;
    const asOf = this.dateOfState();
    const finish = this.data()?.forecast?.finish ?? this.schedule()?.finish;
    return report && report.eac !== null && report.ac !== null && finish !== undefined && finish > asOf
      ? { asOf, at: finish, from: report.ac, value: report.eac } : null;
  });

  constructor() {
    effect(() => {
      this.store.activeProjectId();
      this.correction.set(null);
      this.simulation.set(null);
      this.remaining.set(null);
      this.issueReview.set(null);
      this.compared.set([]);
      this.page.set(0);
      this.registerPage.set(0);
    });
  }
  value(event: Event): string { return (event.target as HTMLInputElement).value; }
  date(point: number | null | undefined): string { return point == null ? '' : this.clock().localText(point); }
  shownDate(point: number | null | undefined): string { return this.date(point).replace('T', ' ') || 'No disponible'; }
  money(value: number | null | undefined, currency = this.data()?.currency ?? 'EUR'): string {
    if (value == null) return 'No disponible';
    let formatter = this.formatters.get(currency);
    if (!formatter) { formatter = new Intl.NumberFormat('es', { style: 'currency', currency }); this.formatters.set(currency, formatter); }
    return formatter.format(value / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
  }
  dateInZone(at: number | null, zone: string): string {
    return at === null ? 'No disponible' : new ProjectClock(zone).localText(at).replace('T', ' ');
  }
  duration(value: number | null | undefined): string { return value == null ? 'No disponible' : `${(value / 60).toLocaleString('es', { maximumFractionDigits: 2 })} h`; }
  metric(key: string, value: number | null): string {
    return (['spi', 'cpi'].includes(key) && value !== null) ? value.toLocaleString('es', { maximumFractionDigits: 4 }) : this.money(value);
  }
  label(id: string): string { return this.taskById().get(id)?.title ?? this.report()?.baseline?.plan.tasks.find((item) => item.id === id)?.title ?? id; }
  select(task: MinuteTask): void { this.store.selectedTaskId.set(task.id); this.historyPage.set(0); this.correction.set(null); }
  go(pane: Pane): void { this.pane.set(pane); this.error.set(''); this.notice.set(''); }
  private form(event: SubmitEvent): (name: string) => string {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    return (name) => String(data.get(name) ?? '').trim();
  }
  private point(text: string, prior?: number | null): number { return prior != null && text === this.date(prior) ? prior : this.clock().parseLocal(text); }
  private maybePoint(text: string, prior?: number | null): number | null { return text ? this.point(text, prior) : null; }
  private amount(text: string): number | null { return text ? readMoney(text, this.data()!.currency) : null; }
  private minutes(text: string, unit: 'h' | 'min' = 'h'): number {
    return readDuration(text, 'working', this.plan()!, unit);
  }
  private failure(error: unknown): void { this.error.set(error instanceof Error ? error.message : 'La operación no se pudo completar.'); }
  private async update(getNext: (data: Management) => Management): Promise<boolean> {
    const base = this.active();
    if (!base?.professionalPlan || this.busy()) return false;
    this.error.set(''); this.notice.set('');
    this.busy.set(true);
    try {
      const data = getNext(base.management ?? newManagement(scheduleProfessional(base.professionalPlan).start, 'EUR'));
      const saved = await this.store.commitProjectUpdate({ ...base, modelVersion: 4, management: data }, false);
      if (saved) this.notice.set('Guardado en SQLite.');
      else this.error.set(this.store.saveError() ?? 'Revise la validación del cambio.');
      return saved;
    } catch (error) { this.failure(error); return false; }
    finally { this.busy.set(false); }
  }
  activate(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update(() => {
      const currency = get('currency').toUpperCase();
      if (!isCurrency(currency)) throw new Error('Introduzca un código de moneda ISO admitido.');
      return newManagement(this.point(get('status')), currency);
    });
  }
  saveState(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, statusAt: this.point(get('status'), data.statusAt) }));
  }
  saveBudget(event: SubmitEvent): void {
    const get = this.form(event);
    const task = this.task();
    if (!task) return;
    void this.update((data) => ({ ...data, budgets: [...data.budgets.filter((item) => item.taskId !== task.id), {
      taskId: task.id, total: this.amount(get('total')), fixed: this.amount(get('fixed')), source: get('source'),
    }] }));
  }
  saveRate(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => {
      const resourceId = get('resource');
      const from = this.point(get('from'));
      return { ...data, rates: [...data.rates.filter((item) => item.resourceId !== resourceId || item.from !== from),
        { resourceId, from, amount: readMoney(get('rate'), data.currency), source: get('source') }] };
    });
  }
  saveCommitment(event: SubmitEvent): void {
    const get = this.form(event);
    const task = this.task();
    if (!task) return;
    void this.update((data) => ({ ...data, commitments: [...data.commitments, {
      id: uuid(), taskId: task.id, at: this.point(get('at')), amount: readMoney(get('amount'), data.currency), description: get('description'),
    }] }));
  }
  existingBudget(taskId: string) { return this.data()?.budgets.find((entry) => entry.taskId === taskId); }
  moneyInput(value: number | null | undefined): string {
    return value == null ? '' : String(value / 10 ** decimalPlaces(this.data()!.currency));
  }
  async record(kind: ExecutionEntry['kind'], event: SubmitEvent): Promise<void> {
    const get = this.form(event);
    const form = event.target as HTMLFormElement;
    const task = this.task();
    if (!task) return;
    const correction = this.correction();
    const prior = this.report()?.observed.get(task.id)?.progress;
    const saved = await this.update((data) => {
      const common = { id: uuid(), taskId: task.id, at: this.point(get('at'), correction?.at), recordedAt: now(),
        replaces: correction?.kind === kind ? correction.id : null, source: get('source') };
      let entry: ExecutionEntry;
      switch (kind) {
        case 'progress': {
          const value = number(get('physical')) * 100;
          if (!Number.isFinite(value) || Math.abs(value - Math.round(value)) > 1e-8) throw new Error('Introduzca un avance físico con hasta dos decimales.');
          entry = { ...common, kind, physical: Math.round(value), state: get('state') as ExecutionState,
            actualStart: this.maybePoint(get('actualStart'), correction?.kind === 'progress' ? correction.actualStart : prior?.actualStart),
            actualFinish: this.maybePoint(get('actualFinish'), correction?.kind === 'progress' ? correction.actualFinish : prior?.actualFinish) };
          break;
        }
        case 'work':
          entry = { ...common, kind, minutes: this.minutes(get('hours')), resourceId: get('resource') || null }; break;
        case 'cost':
          entry = { ...common, kind, amount: readMoney(get('amount'), data.currency), costType: get('type') as CostType,
            commitmentId: get('commitment') || null, resourceId: get('resource') || null }; break;
        case 'remaining':
          entry = { ...common, kind, work: get('work') ? this.minutes(get('work')) : null,
            duration: get('duration') ? this.minutes(get('duration')) : null }; break;
      }
      return { ...data, execution: [...data.execution, entry] };
    });
    if (saved) { this.correction.set(null); form.reset(); }
  }
  capture(event: SubmitEvent): void {
    const get = this.form(event);
    const plan = this.plan();
    const schedule = this.schedule();
    if (!plan || !schedule) return;
    void this.update((data) => {
      const snapshot = captureEconomicBaseline(plan, data, schedule, uuid(), get('name'), now());
      return { ...data, baselines: [...data.baselines, snapshot], activeBaselineId: data.activeBaselineId ?? snapshot.id };
    });
  }
  selectBaseline(id: string): void { void this.update((data) => ({ ...data, activeBaselineId: id || null })); }
  proposeRemaining(): void {
    const base = this.active();
    if (!base?.professionalPlan || !base.management) return;
    const preview = previewRemaining(base.professionalPlan, base.management, now());
    this.remaining.set({ issues: preview.issues, assessment: preview.forecast ? {
      base, next: { ...base, management: { ...base.management, forecast: preview.forecast } }, operation: `op-${uuid()}`,
    } : null });
  }
  async accept(assessment: Assessment, kind: 'remaining' | 'simulation' | 'issue'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true); this.error.set('');
    try {
      await this.store.confirmReviewedProject(assessment.next, assessment.operation, assessment.base);
      if (kind !== 'remaining') {
        this.store.clearPlanningHistory();
        this.simulation.set(null);
        this.issueReview.set(null);
      }
      else this.remaining.set(null);
      this.notice.set('Guardado en SQLite.');
    } catch (error) { this.failure(error); }
    finally { this.busy.set(false); }
  }
  updateDetails(event: SubmitEvent, kind: 'notes' | 'checklist' | 'deliverable'): void {
    const get = this.form(event);
    const selected = this.task();
    if (!selected) return;
    void this.changeDetails(selected.id, (item) => kind === 'notes' ? { ...item, notes: get('notes') } :
      kind === 'checklist' ? { ...item, checklist: [...item.checklist, { id: uuid(), title: get('title'), done: false }] } :
        { ...item, deliverables: [...item.deliverables, { id: uuid(), title: get('title'), criteria: get('criteria'), accepted: false }] });
  }
  private changeDetails(taskId: string, change: (item: TaskDetails) => TaskDetails): Promise<boolean> {
    return this.update((data) => {
      const item = data.details.find((entry) => entry.taskId === taskId) ?? { taskId, notes: '', checklist: [], deliverables: [] };
      return { ...data, details: [...data.details.filter((entry) => entry.taskId !== taskId), change(item)] };
    });
  }
  toggleDetail(taskId: string, id: string, kind: 'checklist' | 'deliverable'): void {
    void this.changeDetails(taskId, (item) => kind === 'checklist' ? {
      ...item, checklist: item.checklist.map((entry) => entry.id === id ? { ...entry, done: !entry.done } : entry),
    } : { ...item, deliverables: item.deliverables.map((entry) => entry.id === id ? { ...entry, accepted: !entry.accepted } : entry) });
  }
  saveRisk(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, risks: [...data.risks, {
      id: uuid(), description: get('description'), category: get('category'), probability: Number(get('probability')),
      impact: Number(get('impact')), owner: get('owner'), prevention: get('prevention'), contingency: get('contingency'),
      reviewAt: this.maybePoint(get('review')), state: 'open', taskIds: get('task') ? [get('task')] : [],
    }] }));
  }
  saveThresholds(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, riskThresholds: { medium: Number(get('medium')), high: Number(get('high')) } }));
  }
  riskClass(score: number): string {
    const limits = this.data()!.riskThresholds;
    return score >= limits.high ? 'Alto' : score >= limits.medium ? 'Medio' : 'Bajo';
  }
  riskState(id: string, event: Event): void {
    const state = this.value(event) as Risk['state'];
    void this.update((data) => ({ ...data, risks: data.risks.map((item) => item.id === id ? { ...item, state } : item) }));
  }
  saveIssue(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, issues: [...data.issues, {
      id: uuid(), description: get('description'), at: this.point(get('at')), owner: get('owner'),
      severity: Number(get('severity')), delay: get('delay') ? this.minutes(get('delay')) : null,
      cost: this.amount(get('cost')), action: get('action'), state: 'open', taskIds: get('task') ? [get('task')] : [],
    }] }));
  }
  issueState(issue: Issue): void {
    const state = issue.state === 'open' ? 'closed' : 'open';
    void this.update((data) => ({ ...data, issues: data.issues.map((item) => item.id === issue.id ? { ...item, state } : item) }));
  }
  proposeIssue(issue: Issue): void {
    const base = this.active();
    if (!base || this.store.saveState() !== 'saved') return;
    this.error.set('');
    this.issueReview.set(null);
    try {
      const next = previewIssueEffect(base, issue.id, now());
      this.issueReview.set({ assessment: { base, next, operation: `op-${uuid()}` }, issue,
        finish: scheduleProfessional(next.professionalPlan!).finish });
    } catch (error) { this.failure(error); }
  }
  saveChange(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, changes: [...data.changes, {
      id: uuid(), before: get('before'), proposal: get('proposal'), reason: get('reason'), impact: get('impact'),
      decision: 'pending', at: this.point(get('at')), taskIds: get('task') ? [get('task')] : [],
    }] }));
  }
  decision(id: string, event: Event): void {
    const decision = this.value(event) as ChangeRequest['decision'];
    void this.update((data) => ({ ...data, changes: data.changes.map((item) => item.id === id ? { ...item, decision, decisionAt: now() } : item) }));
  }
  savePortfolio(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => ({ ...data, portfolio: { program: get('program'), group: get('group'),
      priority: Number(get('priority')), deadline: this.maybePoint(get('deadline'), data.portfolio.deadline) } }));
  }
  async createScenario(event: SubmitEvent, mode: 'copy' | 'blank'): Promise<void> {
    const get = this.form(event);
    const base = this.active();
    if ((mode === 'copy' && !base) || this.busy()) return;
    this.busy.set(true); this.error.set('');
    try {
      const source = this.store.projects().find((item) => item.id === base?.id);
      if (mode === 'copy' && (source !== base || this.store.saveState() !== 'saved')) throw new Error('Confirme los cambios pendientes en SQLite.');
      const zone = get('zone') || this.plan()?.timeZone || 'Europe/Madrid';
      const currency = get('currency').toUpperCase() || this.data()?.currency || 'EUR';
      if (!isCurrency(currency)) throw new Error('Introduzca un código de moneda ISO admitido.');
      const key = JSON.stringify([mode, base?.id, base?.revision, get('name'), get('baseline'), get('start'), get('example'), zone, currency]);
      if (this.creation?.key !== key) {
        const project = mode === 'copy' ? makeScenario(base!, get('name'), get('baseline') || null)
          : blankScenario(get('name'), get('start'), zone, currency, get('example') === 'on');
        this.creation = { key, project };
      }
      const project = this.creation.project;
      await this.store.confirmReviewedProject(project, `create-${project.id}`);
      this.creation = null;
      this.pane.set('simulation');
      if (this.newScenario()) void this.router.navigateByUrl('/gestion', { replaceUrl: true });
    } catch (error) { this.failure(error); }
    finally { this.busy.set(false); }
  }
  advanceClock(event: SubmitEvent): void {
    const get = this.form(event);
    void this.update((data) => {
      const scenario = data.scenario!;
      const clock = this.point(get('clock'), scenario.clock);
      if (clock < scenario.clock) throw new Error('El reloj simulado solo avanza. Use fecha de estado para una consulta retrospectiva.');
      return { ...data, scenario: { ...scenario, clock } };
    });
  }
  proposeEvent(event: SubmitEvent): void {
    const get = this.form(event);
    const base = this.active();
    if (!base?.management?.scenario || this.store.saveState() !== 'saved') return;
    this.error.set(''); this.simulation.set(null);
    try {
      const kind = this.action();
      const info = { id: uuid(), description: get('description') };
      const action: Parameters<typeof simulateEvent>[1] = kind === 'absence' || kind === 'breakdown' ?
        { kind, resourceId: get('resource'), window: { start: this.point(get('start')), end: this.point(get('end')) } } :
        kind === 'delay' || kind === 'deadline' ? { kind, targetId: get('task'), value: this.point(get('end')) } :
          kind === 'duration' ? { kind, targetId: get('task'), value: this.minutes(get('duration')) } :
            kind === 'cost' ? { kind, targetId: get('resource'), value: readMoney(get('rate'), base.management.currency) } :
              kind === 'scope' ? { kind, task: { ...emptyMinuteTask(uuid(), get('title'), this.minutes(get('duration'))),
                ...(this.plan()?.backward ? { constraint: { kind: 'ALAP' as const, at: null } } : {}) } } :
                kind === 'dependency' ? { kind, edge: { id: get('edge') || uuid(), predecessorId: get('predecessor'), successorId: get('task'),
                  type: get('relation') as DependencyType, lag: this.minutes(get('lag') || '0', 'min'), basis: 'working' } } :
                  kind === 'resource' ? { kind, taskId: get('task'), resourceId: get('resource'), amount: number(get('quantity')) } :
                    { kind: 'completion', taskId: get('task'), actual: { start: this.point(get('start')), end: this.point(get('end')) } };
      const next = simulateEvent(base, action, info, now());
      this.simulation.set({ base, next, operation: `op-${info.id}` });
    } catch (error) { this.failure(error); }
  }
  compare(id: string, event: Event): void {
    this.compared.update((list) => (event.target as HTMLInputElement).checked ? [...list, id].slice(0, 3) : list.filter((item) => item !== id));
  }
}
