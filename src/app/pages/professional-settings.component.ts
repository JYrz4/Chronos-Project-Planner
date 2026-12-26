import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import { displayShifts, readShifts } from '../../../engine/professional-input.js';
import type { MinuteCalendar, MinuteResource, ProfessionalPlan, ResourceType } from '../../../engine/professional-types.js';

@Component({
  selector: 'app-professional-settings',
  standalone: true,
  styleUrl: './professional.page.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="minute-page">
      <section class="card">
        <h2>Jornada del proyecto</h2>
        <p>La tarea usa las franjas comunes del proyecto, su calendario propio y los recursos imprescindibles. Cambiar la zona conserva las fechas como instantes y reinterpreta las jornadas en esa zona.</p>
        <form class="fields" (submit)="saveProject($event)">
          <label>{{ plan().backward ? "Inicio de referencia" : "Inicio local" }}<input class="input" type="datetime-local" name="start" required [value]="clock().localText(plan().start)"></label>
          <label>Zona horaria<input class="input" name="zone" required [value]="plan().timeZone"></label>
          <label>Calendario del proyecto<select class="input" name="calendar">
            @for (calendar of plan().calendars; track calendar.id) {
              <option [value]="calendar.id" [selected]="calendar.id === plan().calendarId">{{ calendar.name }}</option>
            }
          </select></label>
          <label>Minutos por día de duración<input class="input number" type="number" min="1" max="1440" name="day" required [value]="plan().minutesPerDay"></label>
          <label>Minutos por semana de duración<input class="input number" type="number" min="1" max="10080" name="week" required [value]="plan().minutesPerWeek"></label>
          <button class="btn btn-primary" type="submit" [disabled]="disabled()">Guardar proyecto y jornada</button>
        </form>
      </section>
      <section class="card">
        <h2>Calendarios reutilizables</h2>
        <p>Escribe franjas como 08:00–12:00, 13:00–17:00. Deja vacío para descanso. Un turno 22:00–06:00 continúa al día siguiente.</p>
        <div class="fields">
          <label>Calendario para editar<select class="input" (change)="calendarId.set(value($event))">
            @for (item of plan().calendars; track item.id) { <option [value]="item.id" [selected]="item.id === calendar()?.id">{{ item.name }}</option> }
          </select></label>
          <button type="button" class="btn" [disabled]="disabled()" (click)="addCalendar()">Añadir calendario</button>
        </div>
        @if (calendar(); as item) {
          @for (selected of [item]; track selected.id) {
            <form class="fields" (submit)="saveCalendar(selected, $event)">
              <label>Nombre del calendario<input class="input" name="name" required maxlength="200" [value]="selected.name"></label>
              @for (weekday of days; track $index) {
                <label>{{ weekday }}<input class="input" [name]="'day' + $index" [value]="shifts(selected.week[$index])" placeholder="Descanso"></label>
              }
              <button type="submit" class="btn btn-primary" [disabled]="disabled()">Guardar horario</button>
              @if (canDeleteCalendar(selected.id)) {
                <button type="button" class="btn" [disabled]="disabled()" (click)="deleteCalendar(selected.id)">Retirar calendario</button>
              }
            </form>
            <details class="task-advanced">
              <summary>Festivos, vacaciones y excepciones</summary>
              <p>La excepción sustituye toda la jornada de esa fecha. Deja vacías las franjas para un día de ausencia.</p>
              <div>
                @for (exception of selected.exceptions.slice(0, 40); track exception.date) {
                  <div class="compact-row">{{ exception.date }} · {{ exception.label }} · {{ shifts(exception.shifts) || 'Sin trabajo' }}
                    <button class="btn btn-sm" type="button" [disabled]="disabled()" (click)="deleteException(selected, exception.date)">Quitar excepción</button>
                  </div>
                }
                @if (selected.exceptions.length > 40) { <p>Se muestran 40 excepciones. Puedes sustituir otra indicando su fecha.</p> }
              </div>
              <form class="fields" (submit)="saveException(selected, $event)">
                <label>Fecha de excepción<input class="input" name="date" type="date" required></label>
                <label>Motivo<input class="input" name="label" maxlength="200" placeholder="Festivo o ausencia"></label>
                <label>Franjas de excepción<input class="input" name="shifts" placeholder="Sin trabajo"></label>
                <button class="btn btn-sm" type="submit" [disabled]="disabled()">Guardar excepción</button>
              </form>
            </details>
          }
        }
      </section>
      <section class="card">
        <h2>Recursos</h2>
        <p>Personas, equipos, instalaciones y servicios aportan capacidad renovable. Los materiales se consumen por cantidad. Las tarifas se guardan por hora o por unidad material.</p>
        <div class="fields">
          <label>Recurso para editar<select class="input" (change)="resourceId.set(value($event))">
            <option value="" [selected]="!resource()">Nuevo recurso</option>
            @for (item of plan().resources; track item.id) { <option [value]="item.id" [selected]="item.id === resource()?.id">{{ item.name }}</option> }
          </select></label>
        </div>
        @for (item of [resource()]; track item?.id) {
          <form class="fields" (submit)="saveResource(item, $event)">
            <label>Nombre del recurso<input class="input" name="name" maxlength="200" [value]="item?.name ?? ''" required></label>
            <label>Clase<select class="input" name="kind">
              @for (type of types; track type[0]) { <option [value]="type[0]" [selected]="(item?.kind ?? 'person') === type[0]">{{ type[1] }}</option> }
            </select></label>
            <label>Calendario del recurso<select class="input" name="calendar">
              <option value="" [selected]="!item?.calendarId">Heredar del proyecto</option>
              @for (cal of plan().calendars; track cal.id) {
                <option [value]="cal.id" [selected]="cal.id === item?.calendarId">{{ cal.name }}</option>
              }
            </select></label>
            <label>Capacidad renovable (%)<input class="input number" name="capacity" type="number" min="0" max="10000" step="any" [value]="item?.capacityPct ?? 100"></label>
            <label>Unidad de material<input class="input" name="unit" maxlength="30" [value]="item?.unit ?? ''" placeholder="p. ej. pieza"></label>
            <label>Tarifa<input class="input number" name="rate" type="number" min="0" step="any" [value]="item?.rate ?? ''"></label>
            <button type="submit" class="btn btn-primary" [disabled]="disabled()">Guardar recurso</button>
            @if (item) { <button type="button" class="btn" [disabled]="disabled()" (click)="deleteResource(item)">Retirar recurso</button> }
          </form>
          @if (item && item.kind !== 'material') {
            <details class="task-advanced">
              <summary>Disponibilidad temporal</summary>
              <p>La capacidad indicada sustituye a la habitual en ese intervalo. Usa 0 % para una ausencia parcial o completa.</p>
              @for (window of item.availability.slice(0, 40); track window.start) {
                <div class="compact-row">{{ clock().localText(window.start) }} → {{ clock().localText(window.end) }} · {{ window.capacityPct }} %
                  <button class="btn btn-sm" type="button" [disabled]="disabled()" (click)="deleteAvailability(item, window.start)">Quitar franja</button>
                </div>
              }
              <form class="fields" (submit)="saveAvailability(item, $event)">
                <label>Desde<input class="input" type="datetime-local" name="start" required></label>
                <label>Hasta<input class="input" type="datetime-local" name="end" required></label>
                <label>Capacidad temporal (%)<input class="input number" type="number" name="capacity" min="0" max="10000" step="any" value="0" required></label>
                <button class="btn btn-sm" type="submit" [disabled]="disabled()">Guardar disponibilidad</button>
              </form>
            </details>
          }
        }
      </section>
    </div>
  `,
})
export class ProfessionalSettingsComponent {
  readonly plan = input.required<ProfessionalPlan>();
  readonly disabled = input(false);
  readonly planChange = output<ProfessionalPlan>();
  readonly inputError = output<string>();
  readonly calendarId = signal('');
  readonly resourceId = signal('');
  readonly calendar = computed<MinuteCalendar | undefined>(() => this.plan().calendars.find((item) => item.id === this.calendarId()) ?? this.plan().calendars.at(0));
  readonly resource = computed(() => this.plan().resources.find((item) => item.id === this.resourceId()) ?? null);
  readonly clock = computed(() => new ProjectClock(this.plan().timeZone));
  readonly days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  readonly types = [['person', 'Persona'], ['equipment', 'Equipo'], ['facility', 'Instalación'], ['service', 'Servicio externo'], ['material', 'Material']] as const;
  readonly shifts = displayShifts;

  value(event: Event): string { return (event.target as HTMLInputElement).value; }
  private submit(event: SubmitEvent, update: (get: (name: string) => string) => void): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    try { update((name) => String(form.get(name) ?? '').trim()); }
    catch (error) { this.inputError.emit(error instanceof Error ? error.message : 'Revisa los valores.'); }
  }
  saveProject(event: SubmitEvent): void {
    this.submit(event, (get) => {
      const current = this.plan();
      const timeZone = get('zone');
      new ProjectClock(timeZone);
      this.planChange.emit({
        ...current, timeZone, start: get('start') === this.clock().localText(current.start) ? current.start : this.clock().parseLocal(get('start')),
        calendarId: get('calendar'), minutesPerDay: Number(get('day')), minutesPerWeek: Number(get('week')),
      });
    });
  }
  private replaceCalendar(calendar: MinuteCalendar): void {
    const plan = this.plan();
    this.planChange.emit({ ...plan, calendars: plan.calendars.map((item) => item.id === calendar.id ? calendar : item) });
  }
  addCalendar(): void {
    const plan = this.plan();
    const base = plan.calendars.find((item) => item.id === plan.calendarId)!;
    const id = crypto.randomUUID();
    this.calendarId.set(id);
    this.planChange.emit({ ...plan, calendars: [...plan.calendars, { id, name: 'Nuevo calendario', week: base.week, exceptions: [] }] });
  }
  canDeleteCalendar(id: string): boolean {
    const plan = this.plan();
    return plan.calendarId !== id && !plan.tasks.some((task) => task.calendarId === id) && !plan.resources.some((item) => item.calendarId === id);
  }
  deleteCalendar(id: string): void {
    if (!this.canDeleteCalendar(id)) return;
    const plan = this.plan();
    this.planChange.emit({ ...plan, calendars: plan.calendars.filter((item) => item.id !== id) });
  }
  saveCalendar(calendar: MinuteCalendar, event: SubmitEvent): void {
    this.submit(event, (get) => this.replaceCalendar({
      ...calendar, name: get('name'), week: this.days.map((_, day) => readShifts(get('day' + day))),
    }));
  }
  saveException(calendar: MinuteCalendar, event: SubmitEvent): void {
    this.submit(event, (get) => this.replaceCalendar({
      ...calendar, exceptions: [...calendar.exceptions.filter((item) => item.date !== get('date')), {
        date: get('date'), label: get('label'), shifts: readShifts(get('shifts')),
      }].sort((a, b) => a.date.localeCompare(b.date)),
    }));
  }
  deleteException(calendar: MinuteCalendar, date: string): void {
    this.replaceCalendar({ ...calendar, exceptions: calendar.exceptions.filter((item) => item.date !== date) });
  }
  private replaceResource(resource: MinuteResource): void {
    const plan = this.plan();
    this.planChange.emit({ ...plan, resources: plan.resources.some((item) => item.id === resource.id)
      ? plan.resources.map((item) => item.id === resource.id ? resource : item) : [...plan.resources, resource] });
  }
  saveResource(current: MinuteResource | null, event: SubmitEvent): void {
    this.submit(event, (get) => {
      const kind = get('kind') as ResourceType;
      const material = kind === 'material';
      if (current && material !== (current.kind === 'material') &&
          this.plan().tasks.some((task) => task.assignments.some((allocation) => allocation.resourceId === current.id))) {
        throw new Error('Retira las asignaciones antes de cambiar entre capacidad renovable y consumo por cantidad.');
      }
      const id = current?.id ?? crypto.randomUUID();
      this.resourceId.set(id);
      this.replaceResource({ id, name: get('name'), kind, calendarId: material ? null : get('calendar') || null,
        capacityPct: material ? null : Number(get('capacity') || '100'), unit: get('unit'),
        rate: get('rate') ? Number(get('rate')) : null, availability: material ? [] : current?.availability ?? [] });
    });
  }
  deleteResource(resource: MinuteResource): void {
    if (!window.confirm(`¿Retirar «${resource.name}» y sus asignaciones?`)) return;
    const plan = this.plan();
    this.planChange.emit({ ...plan, resources: plan.resources.filter((item) => item.id !== resource.id), tasks: plan.tasks.map((task) => ({
      ...task, assignments: task.assignments.filter((item) => item.resourceId !== resource.id),
    })) });
  }
  saveAvailability(resource: MinuteResource, event: SubmitEvent): void {
    this.submit(event, (get) => {
      const start = this.clock().parseLocal(get('start'));
      const end = this.clock().parseLocal(get('end'));
      const capacityPct = Number(get('capacity'));
      this.replaceResource({ ...resource, availability: [
        ...resource.availability.filter((item) => item.start !== start), { start, end, capacityPct },
      ].sort((a, b) => a.start - b.start) });
    });
  }
  deleteAvailability(resource: MinuteResource, start: number): void {
    this.replaceResource({ ...resource, availability: resource.availability.filter((item) => item.start !== start) });
  }
}
