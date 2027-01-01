import { initOnboardingPage } from './login-page.js';

initOnboardingPage();

if (location.pathname === '/' && location.protocol === 'https:' && location.hostname !== 'app.scrtrbot.ru') {
  const link = document.createElement('a');
  link.href = '/connect?login';
  link.textContent = 'Войти с телефоном через Secretary Connect';
  link.style.color = '#96e6d1';
  document.querySelector('main').append(link);
}
