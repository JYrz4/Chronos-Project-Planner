import type { Routes } from '@angular/router';
import { WorkspacesPage } from './pages/workspaces.page';

export const routes: Routes = [
  { path: '', redirectTo: 'workspaces', pathMatch: 'full' },
  { path: 'workspaces', component: WorkspacesPage, title: 'Espacios y Bienvenida — Chronos' },
  { path: 'importar', loadComponent: () => import('./pages/import.page').then((module) => module.ImportPage), title: 'Centro de importación — Chronos' },
  { path: 'plan', loadComponent: () => import('./pages/professional.page').then((module) => module.ProfessionalPage), title: 'Plan por horas — Chronos' },
  { path: 'gestion', loadComponent: () => import('./pages/management.page').then((module) => module.ManagementPage), title: 'Seguimiento — Chronos' },
  { path: 'cartera', loadComponent: () => import('./pages/portfolio.page').then((module) => module.PortfolioPage), title: 'Cartera — Chronos' },
  { path: 'table', loadComponent: () => import('./pages/table.page').then((module) => module.TablePage), title: 'Tabla rápida — Chronos' },
  { path: 'gantt', loadComponent: () => import('./pages/gantt.page').then((module) => module.GanttPage), title: 'Cronograma Gantt — Chronos' },
  { path: 'network', loadComponent: () => import('./pages/network.page').then((module) => module.NetworkPage), title: 'PERT y EDT/WBS — Chronos' },
  { path: 'kanban', loadComponent: () => import('./pages/kanban.page').then((module) => module.KanbanPage), title: 'Tablero Kanban — Chronos' },
  { path: 'academic', loadComponent: () => import('./pages/academic.page').then((module) => module.AcademicPage), title: 'Planificación Académica — Chronos' },
  { path: 'resources', loadComponent: () => import('./pages/resources.page').then((module) => module.ResourcesPage), title: 'Recursos y Carga — Chronos' },
  { path: 'calendar', loadComponent: () => import('./pages/calendar.page').then((module) => module.CalendarPage), title: 'Calendario — Chronos' },
  { path: 'tracking', loadComponent: () => import('./pages/tracking.page').then((module) => module.TrackingPage), title: 'Seguimiento y Curva S — Chronos' },
  { path: 'reports', loadComponent: () => import('./pages/reports.page').then((module) => module.ReportsPage), title: 'Informes y Exportación — Chronos' },
  { path: '**', redirectTo: 'workspaces' },
];
