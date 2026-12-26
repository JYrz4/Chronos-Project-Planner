import { Component, OnChanges, inject, input, signal } from '@angular/core';
import {
  computePortfolioEconomics, exportPortfolioEconomicsCsv, exportPortfolioEconomicsXlsx,
  formatMinorCurrency, validPortfolioFxRate, type PortfolioEconomicsReport, type PortfolioFxRate,
} from '../../../engine/portfolio-economics.js';
import type { PortfolioTreeSnapshot } from '../../../engine/portfolio-types.js';
import type { ChronosProject } from '../../../engine/types.js';
import { ApiService } from '../services/api.service';

type EconomicsScope = { kind: 'all' | 'unassigned' | 'portfolio' | 'program'; id?: string };

@Component({
  selector: 'app-portfolio-economics-panel',
  standalone: true,
  templateUrl: './portfolio-economics-panel.component.html',
  styleUrls: ['./portfolio-economics-panel.component.css'],
})
export class PortfolioEconomicsPanelComponent implements OnChanges {
  private readonly api = inject(ApiService);
  readonly scope = input.required<EconomicsScope>();
  readonly includeArchived = input(false);
  readonly structureRevision = input(0);
  readonly asOfDate = signal(new Date().toISOString().slice(0, 10));
  readonly bucket = signal<'month' | 'week'>('month');
  readonly target = signal('');
  readonly rates = signal<PortfolioFxRate[]>([]);
  readonly from = signal('');
  readonly to = signal('');
  readonly numerator = signal('');
  readonly denominator = signal('');
  readonly effectiveAt = signal('');
  readonly source = signal('');
  readonly authorizedBy = signal('');
  readonly report = signal<PortfolioEconomicsReport | null>(null);
  readonly reportRates = signal<PortfolioFxRate[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly stale = signal(false);
  readonly loadedAt = signal('');
  private request = 0;
  private snapshot: { projects: ChronosProject[]; tree: PortfolioTreeSnapshot } | null = null;

  ngOnChanges(): void { void this.reload(); }
  value(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  setDate(event: Event): void { this.asOfDate.set(this.value(event)); this.stale.set(true); }
  setBucket(event: Event): void { this.bucket.set(this.value(event) === 'week' ? 'week' : 'month'); this.stale.set(true); }
  setTarget(event: Event): void { this.target.set(this.value(event).trim().toUpperCase()); this.stale.set(true); }
  money(value: string | null, currency: string | null): string {
    return currency ? formatMinorCurrency(value, currency) : 'No disponible';
  }
  ratio(value: number | null): string {
    return value === null ? '—' : new Intl.NumberFormat('es-ES', { maximumFractionDigits: 3 }).format(value);
  }

  async reload(): Promise<void> {
    const n = ++this.request;
    this.loading.set(true); this.error.set(''); this.report.set(null); this.snapshot = null;
    try {
      // Existing endpoints return stored plans; compute only when this panel is requested.
      // Compare structure revisions before/after the project listing to avoid a mixed hierarchy.
      const first = await this.api.getPortfolioTree();
      const list = await this.api.listProjects(this.includeArchived());
      const last = await this.api.getPortfolioTree();
      if (n !== this.request) return;
      if (first.structureRevision !== last.structureRevision) throw new Error('La estructura cambió durante la lectura; pulsa Actualizar datos.');
      this.snapshot = { projects: list.map((r) => r.project), tree: last };
      this.loadedAt.set(new Date().toISOString());
      this.calculate();
    } catch (e) {
      if (n === this.request) this.error.set(e instanceof Error ? e.message : 'No se pudo leer la cartera.');
    } finally { if (n === this.request) this.loading.set(false); }
  }

  calculate(): void {
    if (!this.snapshot) return;
    this.error.set('');
    try {
      const t = this.target().trim();
      if (t && !/^[A-Z]{3}$/.test(t)) throw new Error('La moneda objetivo debe tener tres letras ISO (p. ej. EUR).');
      const date = this.asOfDate();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Indica una fecha de corte válida.');
      const opts = this.scope();
      const rates = this.rates().map((r) => ({...r}));
      const {projects,tree} = this.snapshot;
      this.report.set(computePortfolioEconomics(projects,tree.memberships,tree.portfolios,tree.programs,{
        asOfIso: date + 'T23:59:59Z', bucket: this.bucket(), scopeKind: opts.kind,
        scopeId: opts.id ?? null, targetCurrency: t || null, fxRates: rates,
      }));
      this.reportRates.set(rates); this.stale.set(false);
    } catch(e) { this.report.set(null); this.error.set(e instanceof Error ? e.message : 'No se pudo calcular.'); }
  }

  addRate(): void {
    const r: PortfolioFxRate = {
      id: crypto.randomUUID(), fromCurrency: this.from().trim().toUpperCase(), toCurrency: this.to().trim().toUpperCase(),
      rateNumerator: this.numerator().trim(), rateDenominator: this.denominator().trim(), effectiveAt: this.effectiveAt(),
      source: this.source().trim(), authorizedBy: this.authorizedBy().trim(), notes: 'Declaración manual para este informe',
      createdAt:new Date().toISOString(),
    };
    if (!validPortfolioFxRate(r)) { this.error.set('Tipo de cambio inválido: dos monedas distintas, numerador y denominador enteros positivos, fecha, fuente y persona que autoriza son obligatorios.'); return; }
    this.error.set(''); this.rates.update((a)=>[...a,r]); this.stale.set(true);
    this.from.set(''); this.to.set(''); this.numerator.set(''); this.denominator.set(''); this.effectiveAt.set('');
  }
  removeRate(id: string): void { this.rates.update((a)=>a.filter(r=>r.id!==id)); this.stale.set(true); }

  download(kind:'csv'|'xlsx'): void {
    const r=this.report();
    if (!r || this.stale()) return;
    const blob = kind==='csv'
      ? new Blob([exportPortfolioEconomicsCsv(r,this.reportRates())],{type:'text/csv;charset=utf-8'})
      : new Blob([exportPortfolioEconomicsXlsx(r,this.reportRates()).slice().buffer as ArrayBuffer],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
    const url=URL.createObjectURL(blob); const a=document.createElement('a');
    a.href=url; a.download='chronos-economia-'+r.asOfIso.slice(0,10)+'.'+kind; document.body.append(a); a.click(); a.remove();
    window.setTimeout(()=>URL.revokeObjectURL(url),2000);
  }
}

