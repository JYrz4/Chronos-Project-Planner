import { Component, ElementRef, effect, input, viewChild } from '@angular/core';

type Point = { at: number; pv: number | null; ev: number | null; ac: number | null };
type Projection = { at: number; from: number; asOf: number; value: number };
const COLORS = { pv: '#456b98', ev: '#33806b', ac: '#a44b5d', projection: '#9a6b45' };

@Component({
  selector: 'app-economic-series',
  standalone: true,
  styles: [`
    canvas { display: block; width: 100%; height: auto; max-width: 860px; }
    ul { list-style: none; display: flex; flex-wrap: wrap; gap: .7rem; padding: 0; font-size: .82rem; }
    li::before { content: '●'; margin-right: .25rem; color: var(--color); }
  `],
  template: `
    <figure>
      <canvas #plot width="820" height="210" role="img" aria-label="Serie temporal de valor planificado, observaciones y previsión económica"></canvas>
      <figcaption>
        <ul>
          <li [style.--color]="colors.pv">Planificado</li>
          <li [style.--color]="colors.ev">Valor ganado observado</li>
          <li [style.--color]="colors.ac">Coste observado</li>
          @if (projection()) { <li [style.--color]="colors.projection">Trayectoria proyectada hasta EAC</li> }
        </ul>
      </figcaption>
    </figure>
  `,
})
export class EconomicSeriesComponent {
  readonly points = input.required<Point[]>();
  readonly projection = input<Projection | null>(null);
  readonly colors = COLORS;
  private readonly plot = viewChild.required<ElementRef<HTMLCanvasElement>>('plot');

  constructor() {
    effect(() => {
      const positions = this.points();
      const projected = this.projection();
      const canvas = this.plot().nativeElement;
      const context = canvas.getContext('2d');
      if (!context || !positions.length) return;
      const { width, height } = canvas;
      context.clearRect(0, 0, width, height);
      const from = Math.min(positions[0].at, projected?.asOf ?? Infinity);
      const to = Math.max(positions.at(-1)!.at, projected?.at ?? -Infinity);
      const values = positions.flatMap(({ pv, ev, ac }) => [pv ?? 0, ev ?? 0, ac ?? 0]);
      const min = Math.min(0, ...values, projected?.value ?? 0, projected?.from ?? 0);
      const max = Math.max(min + 1, ...values, projected?.value ?? 0, projected?.from ?? 0);
      const x = (minute: number) => 14 + (width - 28) * (minute - from) / Math.max(1, to - from);
      const y = (value: number) => height - 14 - (height - 28) * (value - min) / (max - min);
      context.strokeStyle = '#88888870';
      context.beginPath();
      context.moveTo(14, y(0));
      context.lineTo(width - 14, y(0));
      context.stroke();
      context.lineWidth = 2.8;
      context.strokeStyle = COLORS.pv;
      context.beginPath();
      let connected = false;
      for (const point of positions) {
        if (point.pv === null) { connected = false; continue; }
        if (connected) context.lineTo(x(point.at), y(point.pv));
        else context.moveTo(x(point.at), y(point.pv));
        connected = true;
      }
      context.stroke();
      for (const series of ['ev', 'ac'] as const) {
        context.fillStyle = COLORS[series];
        for (const point of positions) {
          if (point[series] === null) continue;
          context.beginPath();
          context.arc(x(point.at), y(point[series]), 4, 0, Math.PI * 2);
          context.fill();
        }
      }
      if (projected) {
        context.strokeStyle = COLORS.projection;
        context.setLineDash([6, 4]);
        context.beginPath();
        context.moveTo(x(projected.asOf), y(projected.from));
        context.lineTo(x(projected.at), y(projected.value));
        context.stroke();
        context.setLineDash([]);
      }
    });
  }
}
