import { scheduleProject } from './scheduler.js';
import type {
  BaselineSnapshot,
  ChronosProject,
  HolidayDef,
  KanbanColumnId,
  Phase,
  ResourceDef,
  TaskItem,
  TaskStatus,
  WorkCalendar,
} from './types.js';

export const DEMO_PROJECT_IDS = new Set([
  'proj-novagrid-app',
  'proj-bienal-luz',
  'proj-crono-04',
  'proj-microclimas-2026',
  'proj-academico-tfg',
]);

export function isDemoProject(project: Pick<ChronosProject, 'id' | 'isDemo'>): boolean {
  return project.isDemo === true || DEMO_PROJECT_IDS.has(project.id);
}

export interface ProjectTemplateDef {
  id: string;
  name: string;
  category: ChronosProject['category'];
  subtitle: string;
  description: string;
  build: (customName?: string, startDate?: string) => ChronosProject;
}

function defaultCol(status: TaskStatus, progress: number): KanbanColumnId {
  if (status === 'completed' || progress >= 100) return 'done';
  if (status === 'in-progress') return 'in-progress';
  if (status === 'blocked') return 'review';
  return 'todo';
}

function makeTask(
  partial: Partial<TaskItem> & Pick<TaskItem, 'id' | 'code' | 'title' | 'phaseId' | 'order'>,
): TaskItem {
  const status = partial.status ?? 'not-started';
  const progress = partial.progress ?? (status === 'completed' ? 100 : 0);
  return {
    parentId: null,
    durationDays: partial.isMilestone ? 0 : 4,
    effortHours: partial.isMilestone ? 0 : (partial.durationDays ?? 4) * 6,
    progress,
    status,
    priority: 'medium',
    isMilestone: false,
    constraintStartDate: null,
    deadlineDate: null,
    ownerName: 'Equipo',
    tags: [],
    notes: '',
    pert: null,
    academicType: 'general',
    subjectId: null,
    kanbanColumn: partial.kanbanColumn ?? defaultCol(status, progress),
    responsibilityRole: 'R',
    ...partial,
  };
}

function withInitialBaseline(project: ChronosProject, shiftDaysOnBase = 0): ChronosProject {
  const sched = scheduleProject(project);
  const baseline: BaselineSnapshot = {
    id: `base-${project.id}-1`,
    name: 'Línea base inicial aprobada',
    createdAt: project.createdAt,
    entries: project.tasks.map((t) => {
      const s = sched.scheduledById[t.id]!;
      const shiftDate = (iso: string, delta: number) => {
        if (delta === 0) return iso;
        const d = new Date(`${iso}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + delta);
        return d.toISOString().slice(0, 10);
      };
      return {
        taskId: t.id,
        startDate: shiftDate(s.startDate, shiftDaysOnBase),
        endDate: shiftDate(s.endDate, shiftDaysOnBase),
        durationDays: s.durationDays,
        progress: t.progress,
      };
    }),
  };
  return {
    ...project,
    baselines: [baseline],
    activeBaselineId: baseline.id,
  };
}

export function createQuickGanttProject(
  name: string,
  startDate: string,
  rows: Array<{ title: string; durationDays: number; ownerName?: string; sequential?: boolean }>,
  calendar?: WorkCalendar,
): ChronosProject {
  const now = new Date().toISOString();
  const phaseId = 'ph-quick-1';
  const tasks: TaskItem[] = rows.map((row, idx) =>
    makeTask({
      id: `qt-${idx + 1}`,
      code: `T-${idx + 1}`,
      title: row.title.trim() || `Tarea ${idx + 1}`,
      phaseId,
      durationDays: Math.max(1, Math.round(row.durationDays || 1)),
      effortHours: Math.max(1, Math.round(row.durationDays || 1)) * 4,
      ownerName: row.ownerName?.trim() || 'Responsable',
      order: idx + 1,
    }),
  );

  const dependencies = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.sequential !== false) {
      dependencies.push({
        id: `qdep-${i}`,
        predecessorId: tasks[i - 1]!.id,
        successorId: tasks[i]!.id,
        type: 'FS' as const,
        lagDays: 0,
      });
    }
  }

  const effectiveCal: WorkCalendar = calendar
    ? {
        dayMode: calendar.dayMode === 'calendar' ? 'calendar' : 'working',
        workingDays:
          calendar.dayMode === 'calendar'
            ? [0, 1, 2, 3, 4, 5, 6]
            : calendar.workingDays.length > 0
              ? [...calendar.workingDays]
              : [1, 2, 3, 4, 5],
        holidays: [...calendar.holidays],
        hoursPerDay: calendar.hoursPerDay || 8,
      }
    : { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 };

  const proj: ChronosProject = {
    id: `proj-quick-${globalThis.crypto.randomUUID()}`,
    name: name.trim() || 'Cronograma rápido',
    code: 'QCK-01',
    category: 'quick-gantt',
    isDemo: false,
    objective: 'Cronograma ligero creado en modo rápido.',
    description: 'Planificación directa lista para editar barras, dependencias o exportar.',
    status: 'active',
    startDate,
    calendar: effectiveCal,
    phases: [{ id: phaseId, name: 'Planificación directa', order: 1, colorTag: '#162436' }],
    subjects: [],
    tasks,
    dependencies,
    resources: [],
    assignments: [],
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: 'chg-q1', timestamp: now, action: 'Creación rápida', summary: `Creado con ${tasks.length} tareas.` }],
    createdAt: now,
    updatedAt: now,
  };

  return withInitialBaseline(proj);
}

export function createBlankExerciseProject(opts: {
  name?: string;
  code?: string;
  startDate?: string;
  dayMode?: 'working' | 'calendar';
  workingDays?: number[];
  holidays?: HolidayDef[];
}): ChronosProject {
  const now = new Date().toISOString();
  const base = opts.startDate?.trim() || now.slice(0, 10);
  const dayMode = opts.dayMode === 'calendar' ? 'calendar' : 'working';
  const workingDays =
    dayMode === 'calendar'
      ? [0, 1, 2, 3, 4, 5, 6]
      : opts.workingDays && opts.workingDays.length > 0
        ? [...opts.workingDays]
        : [1, 2, 3, 4, 5];

  const proj: ChronosProject = {
    id: `proj-ej-${globalThis.crypto.randomUUID()}`,
    name: opts.name?.trim() || 'Ejercicio de Planificación',
    code: opts.code?.trim() || 'EJ-01',
    category: 'academic',
    isDemo: false,
    objective: 'Planificación creada en tabla rápida para cálculo de Gantt, PERT y ruta crítica (CPM).',
    description: 'Proyecto académico limpio sin recursos complejos obligatorios.',
    status: 'active',
    startDate: base,
    calendar: {
      dayMode,
      workingDays,
      holidays: opts.holidays ? [...opts.holidays] : [],
      hoursPerDay: 8,
    },
    phases: [{ id: 'ph-ej-1', name: 'Actividades', order: 1, colorTag: '#162436' }],
    subjects: [],
    tasks: [],
    dependencies: [],
    resources: [],
    assignments: [],
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: `chg-ej-${Date.now().toString(36)}`, timestamp: now, action: 'Nuevo ejercicio', summary: 'Ejercicio en blanco creado.' }],
    createdAt: now,
    updatedAt: now,
  };
  return withInitialBaseline(proj);
}

export function buildDemoProjects(): ChronosProject[] {
  const now = '2026-12-01T09:00:00.000Z';

  // 1. Software Application Development (with PERT + overallocation example + baseline deviation)
  const softwareProj = withInitialBaseline(
    {
      id: 'proj-novagrid-app',
      name: 'Plataforma NovaGrid v2.0',
      code: 'SW-2026',
      category: 'professional',
      isDemo: true,
      objective: 'Diseñar, desarrollar y desplegar la nueva plataforma web analítica sin interrupción de servicio.',
      description: 'Proyecto ficticio de ingeniería de software con dependencias FS/SS/FF, estimaciones PERT de tres puntos y detección de sobreasignación en QA.',
      status: 'active',
      startDate: '2026-11-02',
      calendar: {
        workingDays: [1, 2, 3, 4, 5],
        holidays: [{ date: '2026-11-09', name: 'Festivo local técnico' }],
        hoursPerDay: 8,
      },
      phases: [
        { id: 'sw-p1', name: '1. Arquitectura y Diseño', order: 1, colorTag: '#162436' },
        { id: 'sw-p2', name: '2. Núcleo y API', order: 2, colorTag: '#2C4968' },
        { id: 'sw-p3', name: '3. Calidad y Despliegue', order: 3, colorTag: '#7D2234' },
      ],
      subjects: [],
      tasks: [
        makeTask({ id: 'sw-t1', code: '1.0', title: 'Fase Arquitectura y Diseño', phaseId: 'sw-p1', durationDays: 1, status: 'completed', progress: 100, ownerName: 'Elena Navarro', order: 1 }),
        makeTask({ id: 'sw-t1a', code: '1.1', title: 'Especificación de dominio y API', phaseId: 'sw-p1', parentId: 'sw-t1', durationDays: 5, effortHours: 36, status: 'completed', progress: 100, priority: 'high', ownerName: 'Elena Navarro', pert: { optimisticDays: 4, likelyDays: 5, pessimisticDays: 8 }, order: 2 }),
        makeTask({ id: 'sw-t1b', code: '1.2', title: 'Prototipo UI y sistema de diseño', phaseId: 'sw-p1', parentId: 'sw-t1', durationDays: 6, effortHours: 42, status: 'completed', progress: 100, ownerName: 'Mateo Solís', pert: { optimisticDays: 4, likelyDays: 6, pessimisticDays: 9 }, order: 3 }),
        makeTask({ id: 'sw-m1', code: 'H1', title: 'Aprobación de arquitectura', phaseId: 'sw-p1', isMilestone: true, durationDays: 0, status: 'completed', progress: 100, ownerName: 'Elena Navarro', order: 4 }),

        makeTask({ id: 'sw-t2', code: '2.0', title: 'Fase Desarrollo de Núcleo', phaseId: 'sw-p2', durationDays: 1, status: 'in-progress', progress: 60, ownerName: 'Carlos Méndez', order: 5 }),
        makeTask({ id: 'sw-t2a', code: '2.1', title: 'Motor de cálculo e indexación', phaseId: 'sw-p2', parentId: 'sw-t2', durationDays: 9, effortHours: 72, status: 'completed', progress: 100, priority: 'critical', ownerName: 'Elena Navarro', pert: { optimisticDays: 7, likelyDays: 9, pessimisticDays: 14 }, order: 6 }),
        makeTask({ id: 'sw-t2b', code: '2.2', title: 'Endpoints REST y persistencia SQL', phaseId: 'sw-p2', parentId: 'sw-t2', durationDays: 8, effortHours: 64, status: 'in-progress', progress: 70, priority: 'high', ownerName: 'Carlos Méndez', pert: { optimisticDays: 6, likelyDays: 8, pessimisticDays: 12 }, order: 7 }),
        makeTask({ id: 'sw-t2c', code: '2.3', title: 'Vistas interactivas frontend', phaseId: 'sw-p2', parentId: 'sw-t2', durationDays: 10, effortHours: 76, status: 'in-progress', progress: 55, ownerName: 'Mateo Solís', pert: { optimisticDays: 8, likelyDays: 10, pessimisticDays: 15 }, order: 8 }),

        makeTask({ id: 'sw-t3a', code: '3.1', title: 'Pruebas de carga e integración', phaseId: 'sw-p3', durationDays: 5, effortHours: 40, status: 'not-started', progress: 0, priority: 'critical', ownerName: 'Lucía Pardo', pert: { optimisticDays: 3, likelyDays: 5, pessimisticDays: 9 }, order: 9 }),
        makeTask({ id: 'sw-t3b', code: '3.2', title: 'Auditoría de seguridad y accesibilidad', phaseId: 'sw-p3', durationDays: 4, effortHours: 32, status: 'not-started', progress: 0, priority: 'high', ownerName: 'Lucía Pardo', order: 10 }),
        makeTask({ id: 'sw-m2', code: 'H2', title: 'Puesta en producción v2.0', phaseId: 'sw-p3', isMilestone: true, durationDays: 0, deadlineDate: '2026-12-18', ownerName: 'Elena Navarro', order: 11 }),
      ],
      dependencies: [
        { id: 'sw-d1', predecessorId: 'sw-t1a', successorId: 'sw-t1b', type: 'SS', lagDays: 2 },
        { id: 'sw-d2', predecessorId: 'sw-t1a', successorId: 'sw-m1', type: 'FS', lagDays: 0 },
        { id: 'sw-d3', predecessorId: 'sw-t1b', successorId: 'sw-m1', type: 'FS', lagDays: 0 },
        { id: 'sw-d4', predecessorId: 'sw-m1', successorId: 'sw-t2a', type: 'FS', lagDays: 0 },
        { id: 'sw-d5', predecessorId: 'sw-t2a', successorId: 'sw-t2b', type: 'SS', lagDays: 3 },
        { id: 'sw-d6', predecessorId: 'sw-t1b', successorId: 'sw-t2c', type: 'FS', lagDays: 0 },
        { id: 'sw-d7', predecessorId: 'sw-t2b', successorId: 'sw-t3a', type: 'FS', lagDays: 0 },
        { id: 'sw-d8', predecessorId: 'sw-t2c', successorId: 'sw-t3a', type: 'FF', lagDays: 2 },
        { id: 'sw-d9', predecessorId: 'sw-t2b', successorId: 'sw-t3b', type: 'FS', lagDays: 0 },
        { id: 'sw-d10', predecessorId: 'sw-t3a', successorId: 'sw-m2', type: 'FS', lagDays: 0 },
        { id: 'sw-d11', predecessorId: 'sw-t3b', successorId: 'sw-m2', type: 'FS', lagDays: 0 },
      ],
      resources: [
        { id: 'sw-r1', name: 'Elena Navarro', role: 'Arquitecta Software', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
        { id: 'sw-r2', name: 'Mateo Solís', role: 'Diseñador UI/Frontend', kind: 'human', dailyCapacityHours: 8, unavailableDates: ['2026-11-16'], userHourlyCost: null, colorTag: '#B86A35' },
        { id: 'sw-r3', name: 'Carlos Méndez', role: 'Ingeniero Backend', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#2C4968' },
        { id: 'sw-r4', name: 'Lucía Pardo', role: 'QA & Seguridad', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#7D2234' },
      ],
      assignments: [
        { id: 'sw-a1', taskId: 'sw-t1a', resourceId: 'sw-r1', allocationPct: 90 },
        { id: 'sw-a2', taskId: 'sw-t1b', resourceId: 'sw-r2', allocationPct: 80 },
        { id: 'sw-a3', taskId: 'sw-t2a', resourceId: 'sw-r1', allocationPct: 100 },
        { id: 'sw-a4', taskId: 'sw-t2b', resourceId: 'sw-r3', allocationPct: 100 },
        { id: 'sw-a5', taskId: 'sw-t2c', resourceId: 'sw-r2', allocationPct: 90 },
        // Deliberate overlap between sw-t3a and sw-t3b on Lucía Pardo to demonstrate overallocation detection
        { id: 'sw-a6', taskId: 'sw-t3a', resourceId: 'sw-r4', allocationPct: 80 },
        { id: 'sw-a7', taskId: 'sw-t3b', resourceId: 'sw-r4', allocationPct: 60 },
      ],
      baselines: [],
      activeBaselineId: null,
      changeLog: [{ id: 'sw-c1', timestamp: now, action: 'Inicio', summary: 'Planificación inicial con métricas PERT y línea base.' }],
      createdAt: now,
      updatedAt: now,
    },
    -2, // Baseline was 2 days earlier -> realistic schedule variance visible in Tracking
  );

  // 2. Cultural Exhibition
  const expoProj = withInitialBaseline({
    id: 'proj-bienal-luz',
    name: 'Bienal de Luz y Territorio',
    code: 'EXP-26',
    category: 'professional',
    isDemo: true,
    objective: 'Comisariar, producir e inaugurar una exposición cultural multidisciplinar en tres salas.',
    description: 'Proyecto ficticio de gestión cultural con coordinación de obra museográfica, seguros, catálogo impreso e inauguración.',
    status: 'active',
    startDate: '2026-11-16',
    calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [{ date: '2026-12-08', name: 'Festivo nacional' }], hoursPerDay: 8 },
    phases: [
      { id: 'ex-p1', name: 'Comisariado y Préstamos', order: 1, colorTag: '#162436' },
      { id: 'ex-p2', name: 'Museografía y Montaje', order: 2, colorTag: '#B86A35' },
      { id: 'ex-p3', name: 'Comunicación e Inauguración', order: 3, colorTag: '#7D2234' },
    ],
    subjects: [],
    tasks: [
      makeTask({ id: 'ex-t1', code: 'C1', title: 'Selección de piezas y contratos', phaseId: 'ex-p1', durationDays: 7, status: 'completed', progress: 100, ownerName: 'Clara Domínguez', order: 1 }),
      makeTask({ id: 'ex-t2', code: 'C2', title: 'Transporte asegurado y embalaje', phaseId: 'ex-p1', durationDays: 5, status: 'in-progress', progress: 50, ownerName: 'Sergio Rueda', order: 2 }),
      makeTask({ id: 'ex-t3', code: 'M1', title: 'Carpintería expositiva y pintura', phaseId: 'ex-p2', durationDays: 8, status: 'in-progress', progress: 40, ownerName: 'Taller Escena', order: 3 }),
      makeTask({ id: 'ex-t4', code: 'M2', title: 'Iluminación de acento y calibrado', phaseId: 'ex-p2', durationDays: 4, ownerName: 'Sergio Rueda', order: 4 }),
      makeTask({ id: 'ex-t5', code: 'D1', title: 'Edición de catálogo y señalética', phaseId: 'ex-p3', durationDays: 6, status: 'in-progress', progress: 65, ownerName: 'Clara Domínguez', order: 5 }),
      makeTask({ id: 'ex-m1', code: 'H-IN', title: 'Inauguración pública de la Bienal', phaseId: 'ex-p3', isMilestone: true, durationDays: 0, ownerName: 'Clara Domínguez', order: 6 }),
    ],
    dependencies: [
      { id: 'ex-d1', predecessorId: 'ex-t1', successorId: 'ex-t2', type: 'FS', lagDays: 0 },
      { id: 'ex-d2', predecessorId: 'ex-t1', successorId: 'ex-t3', type: 'SS', lagDays: 3 },
      { id: 'ex-d3', predecessorId: 'ex-t2', successorId: 'ex-t4', type: 'FS', lagDays: 0 },
      { id: 'ex-d4', predecessorId: 'ex-t3', successorId: 'ex-t4', type: 'FS', lagDays: 0 },
      { id: 'ex-d5', predecessorId: 'ex-t1', successorId: 'ex-t5', type: 'FS', lagDays: 1 },
      { id: 'ex-d6', predecessorId: 'ex-t4', successorId: 'ex-m1', type: 'FS', lagDays: 0 },
      { id: 'ex-d7', predecessorId: 'ex-t5', successorId: 'ex-m1', type: 'FS', lagDays: 0 },
    ],
    resources: [
      { id: 'ex-r1', name: 'Clara Domínguez', role: 'Comisaria', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#7D2234' },
      { id: 'ex-r2', name: 'Sergio Rueda', role: 'Jefe de Montaje', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
      { id: 'ex-r3', name: 'Equipo Iluminación DMX', role: 'Material técnico', kind: 'material', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#B86A35' },
    ],
    assignments: [
      { id: 'ex-a1', taskId: 'ex-t1', resourceId: 'ex-r1', allocationPct: 80 },
      { id: 'ex-a2', taskId: 'ex-t2', resourceId: 'ex-r2', allocationPct: 75 },
      { id: 'ex-a3', taskId: 'ex-t4', resourceId: 'ex-r2', allocationPct: 100 },
      { id: 'ex-a4', taskId: 'ex-t4', resourceId: 'ex-r3', allocationPct: 100 },
    ],
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: 'ex-c1', timestamp: now, action: 'Creación', summary: 'Plan cultural inicializado.' }],
    createdAt: now,
    updatedAt: now,
  });

  // 3. Product Launch
  const launchProj = withInitialBaseline(
    {
      id: 'proj-crono-04',
      name: 'Crono-04 Edición Serie',
      code: 'PRD-04',
      category: 'professional',
      isDemo: true,
      objective: 'Coordinar certificación, embalaje sostenible, campaña comercial y salida al mercado del reloj mecánico Crono-04.',
      description: 'Lanzamiento industrial ficticio con dependencias FF entre fabricación de lote piloto y campaña de prensa.',
      status: 'active',
      startDate: '2026-11-09',
      calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
      phases: [
        { id: 'pr-p1', name: 'Ingeniería y Certificación', order: 1, colorTag: '#162436' },
        { id: 'pr-p2', name: 'Marketing y Canal', order: 2, colorTag: '#B86A35' },
      ],
      subjects: [],
      tasks: [
        makeTask({ id: 'pr-t1', code: 'P1', title: 'Validación lote piloto 200 uds', phaseId: 'pr-p1', durationDays: 8, status: 'completed', progress: 100, ownerName: 'Nora Vidal', order: 1 }),
        makeTask({ id: 'pr-t2', code: 'P2', title: 'Certificación estanqueidad y manuales', phaseId: 'pr-p1', durationDays: 6, status: 'in-progress', progress: 50, ownerName: 'Nora Vidal', order: 2 }),
        makeTask({ id: 'pr-t3', code: 'M1', title: 'Producción fotográfica y dosier', phaseId: 'pr-p2', durationDays: 7, status: 'in-progress', progress: 60, ownerName: 'Iván Lozano', order: 3 }),
        makeTask({ id: 'pr-t4', code: 'M2', title: 'Activación tienda y logística inicial', phaseId: 'pr-p2', durationDays: 5, status: 'not-started', progress: 0, ownerName: 'Iván Lozano', order: 4 }),
        makeTask({ id: 'pr-m1', code: 'H-L', title: 'Apertura oficial de reservas', phaseId: 'pr-p2', isMilestone: true, durationDays: 0, ownerName: 'Nora Vidal', order: 5 }),
      ],
      dependencies: [
        { id: 'pr-d1', predecessorId: 'pr-t1', successorId: 'pr-t2', type: 'FS', lagDays: 0 },
        { id: 'pr-d2', predecessorId: 'pr-t1', successorId: 'pr-t3', type: 'SS', lagDays: 4 },
        { id: 'pr-d3', predecessorId: 'pr-t2', successorId: 'pr-t4', type: 'FS', lagDays: 1 },
        { id: 'pr-d4', predecessorId: 'pr-t3', successorId: 'pr-t4', type: 'FF', lagDays: 0 },
        { id: 'pr-d5', predecessorId: 'pr-t4', successorId: 'pr-m1', type: 'FS', lagDays: 0 },
      ],
      resources: [
        { id: 'pr-r1', name: 'Nora Vidal', role: 'Directora de Producto', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
        { id: 'pr-r2', name: 'Iván Lozano', role: 'Lanzamiento y Canal', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#B86A35' },
      ],
      assignments: [
        { id: 'pr-a1', taskId: 'pr-t1', resourceId: 'pr-r1', allocationPct: 85 },
        { id: 'pr-a2', taskId: 'pr-t2', resourceId: 'pr-r1', allocationPct: 80 },
        { id: 'pr-a3', taskId: 'pr-t3', resourceId: 'pr-r2', allocationPct: 90 },
      ],
      baselines: [],
      activeBaselineId: null,
      changeLog: [],
      createdAt: now,
      updatedAt: now,
    },
    -1,
  );

  // 4. Scientific Research Project
  const scienceProj = withInitialBaseline({
    id: 'proj-microclimas-2026',
    name: 'Microclimas Urbanos 2026',
    code: 'INV-14',
    category: 'professional',
    isDemo: true,
    objective: 'Capturar series térmicas en 12 plazas urbanas, validar modelos de isla de calor y redactar artículo revisado por pares.',
    description: 'Proyecto ficticio de investigación científica con sensores ambientales y análisis estadístico PERT.',
    status: 'active',
    startDate: '2026-11-04',
    calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
    phases: [
      { id: 'sc-p1', name: 'Instrumentación y Campo', order: 1, colorTag: '#162436' },
      { id: 'sc-p2', name: 'Modelado y Publicación', order: 2, colorTag: '#7D2234' },
    ],
    subjects: [],
    tasks: [
      makeTask({ id: 'sc-t1', code: 'I1', title: 'Calibración de nodos térmicos', phaseId: 'sc-p1', durationDays: 5, status: 'completed', progress: 100, ownerName: 'Dra. Beatriz Cruz', pert: { optimisticDays: 4, likelyDays: 5, pessimisticDays: 7 }, order: 1 }),
      makeTask({ id: 'sc-t2', code: 'I2', title: 'Campaña de muestreo de campo', phaseId: 'sc-p1', durationDays: 12, status: 'in-progress', progress: 65, ownerName: 'Tomás Gil', pert: { optimisticDays: 10, likelyDays: 12, pessimisticDays: 18 }, order: 2 }),
      makeTask({ id: 'sc-t3', code: 'A1', title: 'Limpieza y análisis estadístico', phaseId: 'sc-p2', durationDays: 7, status: 'not-started', progress: 0, ownerName: 'Dra. Beatriz Cruz', pert: { optimisticDays: 5, likelyDays: 7, pessimisticDays: 11 }, order: 3 }),
      makeTask({ id: 'sc-t4', code: 'A2', title: 'Redacción de manuscrito y figuras', phaseId: 'sc-p2', durationDays: 6, status: 'not-started', progress: 0, ownerName: 'Dra. Beatriz Cruz', pert: { optimisticDays: 4, likelyDays: 6, pessimisticDays: 9 }, order: 4 }),
      makeTask({ id: 'sc-m1', code: 'H-ENV', title: 'Envío de artículo a revista', phaseId: 'sc-p2', isMilestone: true, durationDays: 0, ownerName: 'Dra. Beatriz Cruz', order: 5 }),
    ],
    dependencies: [
      { id: 'sc-d1', predecessorId: 'sc-t1', successorId: 'sc-t2', type: 'FS', lagDays: 0 },
      { id: 'sc-d2', predecessorId: 'sc-t2', successorId: 'sc-t3', type: 'SS', lagDays: 6 },
      { id: 'sc-d3', predecessorId: 'sc-t3', successorId: 'sc-t4', type: 'FS', lagDays: 0 },
      { id: 'sc-d4', predecessorId: 'sc-t4', successorId: 'sc-m1', type: 'FS', lagDays: 0 },
    ],
    resources: [
      { id: 'sc-r1', name: 'Dra. Beatriz Cruz', role: 'Investigadora Principal', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#7D2234' },
      { id: 'sc-r2', name: 'Tomás Gil', role: 'Técnico de Campo', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
      { id: 'sc-r3', name: 'Estación portátil ×12', role: 'Equipamiento científico', kind: 'material', dailyCapacityHours: 24, unavailableDates: [], userHourlyCost: null, colorTag: '#B86A35' },
    ],
    assignments: [
      { id: 'sc-a1', taskId: 'sc-t1', resourceId: 'sc-r1', allocationPct: 80 },
      { id: 'sc-a2', taskId: 'sc-t2', resourceId: 'sc-r2', allocationPct: 100 },
      { id: 'sc-a3', taskId: 'sc-t2', resourceId: 'sc-r3', allocationPct: 100 },
      { id: 'sc-a4', taskId: 'sc-t3', resourceId: 'sc-r1', allocationPct: 90 },
    ],
    baselines: [],
    activeBaselineId: null,
    changeLog: [],
    createdAt: now,
    updatedAt: now,
  });

  // 5. Academic Project: TFG + Cuatrimestre (Subjects, Exams, Lab Practices, Deliveries, Group RACI, PERT, Kanban)
  const academicProj = withInitialBaseline({
    id: 'proj-academico-tfg',
    name: 'Cuatrimestre y TFG — Ingeniería de Sistemas',
    code: 'ACAD-26',
    category: 'academic',
    isDemo: true,
    objective: 'Coordinar el Trabajo de Fin de Grado junto con entregas grupales, prácticas de laboratorio y exámenes finales del cuatrimestre.',
    description: 'Espacio académico unificado: asignaturas, hitos de examen, prácticas evaluables, reparto RACI en grupo, estimación PERT de memoria y tablero Kanban.',
    status: 'active',
    startDate: '2026-11-09',
    calendar: {
      workingDays: [1, 2, 3, 4, 5, 6], // Academic study includes Saturday
      holidays: [{ date: '2026-12-08', name: 'Festivo académico' }],
      hoursPerDay: 6,
    },
    phases: [
      { id: 'ac-p1', name: 'TFG · Investigación y Prototipo', order: 1, colorTag: '#162436' },
      { id: 'ac-p2', name: 'Prácticas y Trabajo Grupal', order: 2, colorTag: '#B86A35' },
      { id: 'ac-p3', name: 'Evaluaciones y Defensas', order: 3, colorTag: '#7D2234' },
    ],
    subjects: [
      { id: 'sub-tfg', code: 'TFG-12', name: 'Trabajo de Fin de Grado', credits: 12, term: 'Anual / Q2', colorTag: '#7D2234', tutorName: 'Prof. Álvaro Martín' },
      { id: 'sub-alg', code: 'ALG-06', name: 'Algoritmia Avanzada', credits: 6, term: '1.º Cuatrimestre', colorTag: '#162436', tutorName: 'Dra. Sofía León' },
      { id: 'sub-sis', code: 'SIS-06', name: 'Sistemas Distribuidos', credits: 6, term: '1.º Cuatrimestre', colorTag: '#B86A35', tutorName: 'Prof. Diego Cano' },
      { id: 'sub-gest', code: 'GP-06', name: 'Dirección de Proyectos', credits: 6, term: '1.º Cuatrimestre', colorTag: '#2C4968', tutorName: 'Dra. Paula Vera' },
    ],
    tasks: [
      makeTask({ id: 'ac-t1', code: 'TFG.1', title: 'Estado del arte y marco teórico', phaseId: 'ac-p1', subjectId: 'sub-tfg', academicType: 'study', durationDays: 7, effortHours: 28, status: 'completed', progress: 100, ownerName: 'Laura Pérez', responsibilityRole: 'R', pert: { optimisticDays: 5, likelyDays: 7, pessimisticDays: 10 }, order: 1 }),
      makeTask({ id: 'ac-t2', code: 'TFG.2', title: 'Desarrollo experimental del prototipo', phaseId: 'ac-p1', subjectId: 'sub-tfg', academicType: 'practice', durationDays: 10, effortHours: 48, status: 'in-progress', progress: 55, priority: 'critical', ownerName: 'Laura Pérez', responsibilityRole: 'A', pert: { optimisticDays: 8, likelyDays: 10, pessimisticDays: 15 }, order: 2 }),
      makeTask({ id: 'ac-t3', code: 'PR.1', title: 'Práctica grupal 2 · Clúster replicado', phaseId: 'ac-p2', subjectId: 'sub-sis', academicType: 'group-session', durationDays: 6, effortHours: 24, status: 'in-progress', progress: 70, priority: 'high', ownerName: 'Equipo Grupo B', responsibilityRole: 'R', kanbanColumn: 'in-progress', order: 3 }),
      makeTask({ id: 'ac-t4', code: 'PR.2', title: 'Redacción memoria y pruebas grupales', phaseId: 'ac-p2', subjectId: 'sub-gest', academicType: 'delivery', durationDays: 5, effortHours: 20, status: 'not-started', progress: 0, ownerName: 'Daniel Ortiz', responsibilityRole: 'C', kanbanColumn: 'todo', order: 4 }),
      makeTask({ id: 'ac-t5', code: 'EST.1', title: 'Bloque de estudio intensivo Algoritmia', phaseId: 'ac-p3', subjectId: 'sub-alg', academicType: 'study', durationDays: 6, effortHours: 30, status: 'not-started', progress: 0, priority: 'high', ownerName: 'Laura Pérez', responsibilityRole: 'R', kanbanColumn: 'backlog', order: 5 }),
      makeTask({ id: 'ac-m1', code: 'EX.1', title: 'Examen parcial Algoritmia Avanzada', phaseId: 'ac-p3', subjectId: 'sub-alg', academicType: 'exam', isMilestone: true, durationDays: 0, constraintStartDate: '2026-12-04', ownerName: 'Laura Pérez', responsibilityRole: 'A', kanbanColumn: 'todo', order: 6 }),
      makeTask({ id: 'ac-m2', code: 'ENT.1', title: 'Entrega oficial depósito TFG', phaseId: 'ac-p3', subjectId: 'sub-tfg', academicType: 'delivery', isMilestone: true, durationDays: 0, deadlineDate: '2026-12-22', ownerName: 'Laura Pérez', responsibilityRole: 'A', kanbanColumn: 'todo', order: 7 }),
    ],
    dependencies: [
      { id: 'ac-d1', predecessorId: 'ac-t1', successorId: 'ac-t2', type: 'FS', lagDays: 0 },
      { id: 'ac-d2', predecessorId: 'ac-t3', successorId: 'ac-t4', type: 'FS', lagDays: 0 },
      { id: 'ac-d3', predecessorId: 'ac-t5', successorId: 'ac-m1', type: 'FS', lagDays: 0 },
      { id: 'ac-d4', predecessorId: 'ac-t2', successorId: 'ac-m2', type: 'FS', lagDays: 0 },
      { id: 'ac-d5', predecessorId: 'ac-t4', successorId: 'ac-m2', type: 'FS', lagDays: 0 },
    ],
    resources: [
      { id: 'ac-r1', name: 'Laura Pérez', role: 'Estudiante / Autora TFG', kind: 'human', dailyCapacityHours: 6, unavailableDates: [], userHourlyCost: null, colorTag: '#7D2234' },
      { id: 'ac-r2', name: 'Daniel Ortiz', role: 'Compañero Grupo B', kind: 'human', dailyCapacityHours: 5, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
      { id: 'ac-r3', name: 'Laboratorio C-204', role: 'Espacio / Banco de pruebas', kind: 'material', dailyCapacityHours: 6, unavailableDates: [], userHourlyCost: null, colorTag: '#B86A35' },
    ],
    assignments: [
      { id: 'ac-a1', taskId: 'ac-t1', resourceId: 'ac-r1', allocationPct: 80 },
      { id: 'ac-a2', taskId: 'ac-t2', resourceId: 'ac-r1', allocationPct: 90 },
      { id: 'ac-a3', taskId: 'ac-t3', resourceId: 'ac-r2', allocationPct: 80 },
      { id: 'ac-a4', taskId: 'ac-t3', resourceId: 'ac-r3', allocationPct: 60 },
    ],
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: 'ac-c1', timestamp: now, action: 'Inicio académico', summary: 'Planificación del cuatrimestre y TFG creada.' }],
    createdAt: now,
    updatedAt: now,
  });

  return [softwareProj, academicProj, expoProj, launchProj, scienceProj];
}

const DAY_MS = 86_400_000;
const shiftIso = (iso: string | null, days: number) => iso === null ? null
  : new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * A template derived from an example starts clean (A-38): no progress, no example baseline or history,
 * task constraints and deadlines moved with the chosen start date, and the example's dated holidays and
 * unavailability not copied (they belong to the example's year), with a note saying so.
 */
function templateFromExample(demo: ChronosProject, prefix: string, name: string, startDate?: string): ChronosProject {
  const now = new Date().toISOString();
  const local = new Date();
  const today = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
  const start = startDate ?? today;
  const delta = Math.round((Date.parse(`${start}T00:00:00Z`) - Date.parse(`${demo.startDate}T00:00:00Z`)) / DAY_MS);
  const copy = structuredClone(demo);
  const dropped = copy.calendar.holidays.length + copy.resources.reduce((sum, resource) => sum + resource.unavailableDates.length, 0);
  const project: ChronosProject = {
    ...copy,
    id: `${prefix}-${globalThis.crypto.randomUUID()}`,
    name,
    isDemo: false,
    status: 'active',
    startDate: start,
    calendar: { ...copy.calendar, holidays: [] },
    resources: copy.resources.map((resource) => ({ ...resource, unavailableDates: [] })),
    tasks: copy.tasks.map((task) => ({
      ...task,
      progress: 0,
      status: 'not-started',
      kanbanColumn: task.kanbanColumn === 'backlog' ? 'backlog' : 'todo',
      constraintStartDate: shiftIso(task.constraintStartDate, delta),
      deadlineDate: shiftIso(task.deadlineDate, delta),
    })),
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: `chg-tpl-${globalThis.crypto.randomUUID()}`, timestamp: now, action: 'Plantilla',
      summary: `Creado desde la plantilla "${demo.name}" con inicio ${start}.${dropped ? ` No se copiaron ${dropped} festivos o indisponibilidades fechados del ejemplo: revise el calendario.` : ''}` }],
    createdAt: now,
    updatedAt: now,
  };
  return withInitialBaseline(project);
}

export const PROJECT_TEMPLATES: ProjectTemplateDef[] = [
  {
    id: 'tpl-trabajo-grupal',
    name: 'Trabajo Universitario Grupal',
    category: 'academic',
    subtitle: 'Reparto RACI, sesiones y entrega final',
    description: 'Estructura lista para prácticas en equipo con reparto de tareas, revisión cruzada e hito de entrega.',
    build: (customName, startDate) => {
      const base = startDate ?? new Date().toISOString().slice(0, 10);
      const now = new Date().toISOString();
      const phases: Phase[] = [
        { id: 'tg-p1', name: 'Arranque y Reparto', order: 1, colorTag: '#162436' },
        { id: 'tg-p2', name: 'Ejecución y Revisión', order: 2, colorTag: '#B86A35' },
      ];
      return withInitialBaseline({
        id: `proj-tg-${globalThis.crypto.randomUUID()}`,
        name: customName || 'Trabajo Grupal de Asignatura',
        code: 'GRP-01',
        category: 'academic',
        objective: 'Completar el entregable grupal repartiendo cargas de forma equitativa.',
        description: 'Plantilla académica con roles RACI y tablero Kanban integrado.',
        status: 'active',
        startDate: base,
        calendar: { workingDays: [1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 4 },
        phases,
        subjects: [{ id: 'sub-1', code: 'ASIG-1', name: 'Asignatura principal', credits: 6, term: 'Cuatrimestre actual', colorTag: '#B86A35', tutorName: 'Profesorado' }],
        tasks: [
          makeTask({ id: 'tg-1', code: '1.1', title: 'Reunión inicial y reparto RACI', phaseId: 'tg-p1', subjectId: 'sub-1', academicType: 'group-session', durationDays: 2, ownerName: 'Coordinación', responsibilityRole: 'A', order: 1 }),
          makeTask({ id: 'tg-2', code: '1.2', title: 'Bloque técnico A', phaseId: 'tg-p2', subjectId: 'sub-1', academicType: 'practice', durationDays: 5, ownerName: 'Integrante 1', responsibilityRole: 'R', order: 2 }),
          makeTask({ id: 'tg-3', code: '1.3', title: 'Bloque técnico B', phaseId: 'tg-p2', subjectId: 'sub-1', academicType: 'practice', durationDays: 5, ownerName: 'Integrante 2', responsibilityRole: 'R', order: 3 }),
          makeTask({ id: 'tg-4', code: '1.4', title: 'Integración, revisión y memoria', phaseId: 'tg-p2', subjectId: 'sub-1', academicType: 'delivery', durationDays: 3, ownerName: 'Equipo completo', responsibilityRole: 'C', order: 4 }),
          makeTask({ id: 'tg-m', code: 'ENT', title: 'Entrega oficial en campus', phaseId: 'tg-p2', subjectId: 'sub-1', academicType: 'delivery', isMilestone: true, durationDays: 0, ownerName: 'Coordinación', responsibilityRole: 'A', order: 5 }),
        ],
        dependencies: [
          { id: 'tgd-1', predecessorId: 'tg-1', successorId: 'tg-2', type: 'FS', lagDays: 0 },
          { id: 'tgd-2', predecessorId: 'tg-1', successorId: 'tg-3', type: 'FS', lagDays: 0 },
          { id: 'tgd-3', predecessorId: 'tg-2', successorId: 'tg-4', type: 'FS', lagDays: 0 },
          { id: 'tgd-4', predecessorId: 'tg-3', successorId: 'tg-4', type: 'FS', lagDays: 0 },
          { id: 'tgd-5', predecessorId: 'tg-4', successorId: 'tg-m', type: 'FS', lagDays: 0 },
        ],
        resources: [],
        assignments: [],
        baselines: [],
        activeBaselineId: null,
        changeLog: [],
        createdAt: now,
        updatedAt: now,
      });
    },
  },
  {
    id: 'tpl-tfg',
    name: 'Trabajo de Fin de Grado (TFG)',
    category: 'academic',
    subtitle: 'PERT en memoria, prototipo y defensa',
    description: 'Planificación completa de TFG con estimaciones optimista/probable/pesimista y hitos de seguimiento con tutoría.',
    build: (customName, startDate) => {
      const base = startDate ?? new Date().toISOString().slice(0, 10);
      const now = new Date().toISOString();
      return withInitialBaseline({
        id: `proj-tfg-${globalThis.crypto.randomUUID()}`,
        name: customName || 'Proyecto TFG',
        code: 'TFG-01',
        category: 'academic',
        objective: 'Planificar investigación, desarrollo, memoria y defensa del TFG.',
        description: 'Plantilla de Trabajo de Fin de Grado con PERT y red de precedencias.',
        status: 'active',
        startDate: base,
        calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 6 },
        phases: [
          { id: 'tfg-p1', name: 'Documentación', order: 1, colorTag: '#162436' },
          { id: 'tfg-p2', name: 'Desarrollo y Validación', order: 2, colorTag: '#B86A35' },
          { id: 'tfg-p3', name: 'Memoria y Defensa', order: 3, colorTag: '#7D2234' },
        ],
        subjects: [{ id: 'sub-tfg', code: 'TFG', name: 'Trabajo de Fin de Grado', credits: 12, term: 'Curso actual', colorTag: '#7D2234', tutorName: 'Tutor/a académico' }],
        tasks: [
          makeTask({ id: 'tf-1', code: 'T1', title: 'Anteproyecto y revisión bibliográfica', phaseId: 'tfg-p1', subjectId: 'sub-tfg', academicType: 'study', durationDays: 8, pert: { optimisticDays: 6, likelyDays: 8, pessimisticDays: 12 }, ownerName: 'Estudiante', order: 1 }),
          makeTask({ id: 'tf-2', code: 'T2', title: 'Implementación y pruebas', phaseId: 'tfg-p2', subjectId: 'sub-tfg', academicType: 'practice', durationDays: 14, pert: { optimisticDays: 10, likelyDays: 14, pessimisticDays: 22 }, ownerName: 'Estudiante', order: 2 }),
          makeTask({ id: 'tf-3', code: 'T3', title: 'Redacción final de memoria', phaseId: 'tfg-p3', subjectId: 'sub-tfg', academicType: 'delivery', durationDays: 8, pert: { optimisticDays: 6, likelyDays: 8, pessimisticDays: 12 }, ownerName: 'Estudiante', order: 3 }),
          makeTask({ id: 'tf-m', code: 'DEF', title: 'Depósito y defensa ante tribunal', phaseId: 'tfg-p3', subjectId: 'sub-tfg', academicType: 'exam', isMilestone: true, durationDays: 0, ownerName: 'Estudiante', order: 4 }),
        ],
        dependencies: [
          { id: 'tfd-1', predecessorId: 'tf-1', successorId: 'tf-2', type: 'FS', lagDays: 0 },
          { id: 'tfd-2', predecessorId: 'tf-2', successorId: 'tf-3', type: 'SS', lagDays: 8 },
          { id: 'tfd-3', predecessorId: 'tf-3', successorId: 'tf-m', type: 'FS', lagDays: 0 },
        ],
        resources: [],
        assignments: [],
        baselines: [],
        activeBaselineId: null,
        changeLog: [],
        createdAt: now,
        updatedAt: now,
      });
    },
  },
  {
    id: 'tpl-ingenieria',
    name: 'Proyecto de Ingeniería',
    category: 'professional',
    subtitle: 'Especificación, diseño, verificación y entrega',
    description: 'Estructura técnica clásica con dependencias múltiples, ruta crítica e hitos de control.',
    build: (customName, startDate) => {
      const base = startDate ?? new Date().toISOString().slice(0, 10);
      const now = new Date().toISOString();
      return withInitialBaseline({
        id: `proj-ing-${globalThis.crypto.randomUUID()}`,
        name: customName || 'Proyecto Técnico de Ingeniería',
        code: 'ING-01',
        category: 'professional',
        objective: 'Ejecutar diseño básico, ingeniería de detalle, pruebas y recepción técnica.',
        description: 'Plantilla técnica preparada para análisis CPM y PERT.',
        status: 'active',
        startDate: base,
        calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
        phases: [
          { id: 'in-p1', name: 'Ingeniería Básica', order: 1, colorTag: '#162436' },
          { id: 'in-p2', name: 'Ejecución y Ensayos', order: 2, colorTag: '#7D2234' },
        ],
        subjects: [],
        tasks: [
          makeTask({ id: 'in-1', code: 'E1', title: 'Requisitos y cálculo preliminar', phaseId: 'in-p1', durationDays: 6, ownerName: 'Ingeniería', order: 1 }),
          makeTask({ id: 'in-2', code: 'E2', title: 'Planos y especificaciones técnicas', phaseId: 'in-p1', durationDays: 8, ownerName: 'Oficina Técnica', order: 2 }),
          makeTask({ id: 'in-3', code: 'E3', title: 'Montaje / prototipado', phaseId: 'in-p2', durationDays: 10, ownerName: 'Taller', order: 3 }),
          makeTask({ id: 'in-4', code: 'E4', title: 'Ensayos de aceptación', phaseId: 'in-p2', durationDays: 4, ownerName: 'Calidad', order: 4 }),
          makeTask({ id: 'in-m', code: 'H-ACT', title: 'Acta de validación final', phaseId: 'in-p2', isMilestone: true, durationDays: 0, ownerName: 'Dirección', order: 5 }),
        ],
        dependencies: [
          { id: 'ind-1', predecessorId: 'in-1', successorId: 'in-2', type: 'FS', lagDays: 0 },
          { id: 'ind-2', predecessorId: 'in-2', successorId: 'in-3', type: 'FS', lagDays: 0 },
          { id: 'ind-3', predecessorId: 'in-3', successorId: 'in-4', type: 'FS', lagDays: 0 },
          { id: 'ind-4', predecessorId: 'in-4', successorId: 'in-m', type: 'FS', lagDays: 0 },
        ],
        resources: [],
        assignments: [],
        baselines: [],
        activeBaselineId: null,
        changeLog: [],
        createdAt: now,
        updatedAt: now,
      });
    },
  },
  {
    id: 'tpl-examenes',
    name: 'Preparación de Exámenes',
    category: 'academic',
    subtitle: 'Bloques de temario, simulacros y fechas de examen',
    description: 'Organiza bloques de estudio por asignatura, sesiones de repaso y exámenes como hitos clave.',
    build: (customName, startDate) => {
      const base = startDate ?? new Date().toISOString().slice(0, 10);
      const now = new Date().toISOString();
      return withInitialBaseline({
        id: `proj-exm-${globalThis.crypto.randomUUID()}`,
        name: customName || 'Plan de Exámenes',
        code: 'EXM-01',
        category: 'academic',
        objective: 'Distribuir el estudio de temas y simulacros antes de cada examen.',
        description: 'Calendario académico de preparación por bloques.',
        status: 'active',
        startDate: base,
        calendar: { workingDays: [1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 6 },
        phases: [
          { id: 'exm-p1', name: 'Primera Vuelta de Temario', order: 1, colorTag: '#162436' },
          { id: 'exm-p2', name: 'Simulacros y Exámenes', order: 2, colorTag: '#7D2234' },
        ],
        subjects: [
          { id: 's-a', code: 'MAT', name: 'Asignatura A', credits: 6, term: 'Convocatoria', colorTag: '#162436', tutorName: '' },
          { id: 's-b', code: 'FIS', name: 'Asignatura B', credits: 6, term: 'Convocatoria', colorTag: '#B86A35', tutorName: '' },
        ],
        tasks: [
          makeTask({ id: 'exm-1', code: 'A.1', title: 'Bloque 1–4 Asignatura A', phaseId: 'exm-p1', subjectId: 's-a', academicType: 'study', durationDays: 5, ownerName: 'Estudiante', order: 1 }),
          makeTask({ id: 'exm-2', code: 'B.1', title: 'Bloque 1–4 Asignatura B', phaseId: 'exm-p1', subjectId: 's-b', academicType: 'study', durationDays: 5, ownerName: 'Estudiante', order: 2 }),
          makeTask({ id: 'exm-3', code: 'SIM', title: 'Resolución de exámenes anteriores', phaseId: 'exm-p2', subjectId: 's-a', academicType: 'study', durationDays: 3, ownerName: 'Estudiante', order: 3 }),
          makeTask({ id: 'exm-m1', code: 'EX-A', title: 'Examen Asignatura A', phaseId: 'exm-p2', subjectId: 's-a', academicType: 'exam', isMilestone: true, durationDays: 0, ownerName: 'Estudiante', order: 4 }),
          makeTask({ id: 'exm-m2', code: 'EX-B', title: 'Examen Asignatura B', phaseId: 'exm-p2', subjectId: 's-b', academicType: 'exam', isMilestone: true, durationDays: 0, ownerName: 'Estudiante', order: 5 }),
        ],
        dependencies: [
          { id: 'exd-1', predecessorId: 'exm-1', successorId: 'exm-3', type: 'FS', lagDays: 0 },
          { id: 'exd-2', predecessorId: 'exm-3', successorId: 'exm-m1', type: 'FS', lagDays: 0 },
          { id: 'exd-3', predecessorId: 'exm-2', successorId: 'exm-m2', type: 'FS', lagDays: 0 },
        ],
        resources: [],
        assignments: [],
        baselines: [],
        activeBaselineId: null,
        changeLog: [],
        createdAt: now,
        updatedAt: now,
      });
    },
  },
  {
    id: 'tpl-software',
    name: 'Desarrollo de Software',
    category: 'professional',
    subtitle: 'Diseño, API, frontend, QA y despliegue',
    description: 'Plantilla ágil-estructurada para entregas de producto digital.',
    build: (customName, startDate) => templateFromExample(buildDemoProjects()[0]!, 'proj-sw', customName || 'Nuevo Proyecto Software', startDate),
  },
  {
    id: 'tpl-cultural',
    name: 'Exposición o Evento Cultural',
    category: 'professional',
    subtitle: 'Comisariado, montaje, catálogo e inauguración',
    description: 'Plantilla para organización de eventos culturales, congresos o exposiciones.',
    build: (customName, startDate) => templateFromExample(buildDemoProjects()[2]!, 'proj-cul', customName || 'Nueva Exposición Cultural', startDate),
  },
  {
    id: 'tpl-investigacion',
    name: 'Investigación Científica',
    category: 'professional',
    subtitle: 'Instrumentación, muestreo, análisis y manuscrito',
    description: 'Incluye estimaciones PERT de incertidumbre experimental.',
    build: (customName, startDate) => templateFromExample(buildDemoProjects()[4]!, 'proj-inv', customName || 'Nuevo Proyecto de Investigación', startDate),
  },
];

export const REUSABLE_RESOURCES_CATALOG: ResourceDef[] = [
  { id: 'rc-1', name: 'Coordinación general', role: 'Project Manager', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#162436' },
  { id: 'rc-2', name: 'Especialista técnico', role: 'Ingeniería', kind: 'human', dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#B86A35' },
];
