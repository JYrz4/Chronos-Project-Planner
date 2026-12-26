import { bootstrapApplication } from '@angular/platform-browser';
import { AppComponent } from './app/app.component';
import { appConfig } from './app/app.config';

try {
  const theme = localStorage.getItem('chronos-theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
} catch { /* Continue with the default theme if browser storage is unavailable. */ }

bootstrapApplication(AppComponent, appConfig).catch((err) => console.error(err));
