// SPDX-License-Identifier: GPL-3.0-or-later
// The weather button and panel (docs/WEATHER.md): one compact button on the right shows the live conditions and the
// temperature; it opens a panel with what the report says, where it comes from and how old it is, and with manual
// controls and a way back to live weather. Sky previews leave the ground snow setting alone.
import {rainChoices} from '../rainfall.js';
import {SEASONS} from '../season.js';
import {liveWeather, manualWeather, onWeatherState, setManualWeather, weather, weatherMode} from '../weather.js';
import {iconSvg, weatherView} from './weather-view.js';
import {say} from './weather-text.js';
import './weather.css';

// Builds the button and the panel into the HUD. `seasons` is season.js's follower (with choose), `pinned` whether
// the view keeps the calendar (live weather off), `isNight(now)` whether the sun is down at the city.
export function installWeatherPanel({hud, rain = null, seasons = null, pinned = false, isNight = () => false,
  now = () => Date.now() / 1000, timers = globalThis, onLayout = () => {}}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'weather-button';
  button.className = 'hud-icon hud-weather';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'weather-panel');
  button.innerHTML = '<span class="weather-icon"></span><span class="weather-temperature" aria-hidden="true"></span>';
  hud.append(button);

  const panel = document.createElement('dialog');
  panel.id = 'weather-panel';
  panel.className = 'weather-dialog';
  panel.setAttribute('aria-labelledby', 'weather-title');
  panel.innerHTML = `<header><h2 id="weather-title" tabindex="-1"></h2><button type="button" class="weather-close"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button></header>
    <p class="weather-mode" role="status"><strong></strong> <span></span></p>
    <dl class="weather-rows"></dl>
    <ul class="weather-sources"></ul>
    <p class="weather-drawn"></p>
    <section class="weather-manual" aria-labelledby="weather-manual-heading">
      <h3 id="weather-manual-heading"></h3>
      <label class="rain-choice"><span></span><select></select></label>
      <fieldset class="weather-seasons"><legend></legend></fieldset>
      <label class="weather-snow"><span></span><input type="range" min="0" max="100" step="1"><output aria-live="off"></output></label>
      <button type="button" class="weather-back"></button>
    </section>`;
  hud.append(panel);
  const $ = selector => panel.querySelector(selector);
  const close = $('.weather-close'), back = $('.weather-back'), range = $('.weather-snow input');
  $('#weather-title').textContent = say('title');
  close.setAttribute('aria-label', say('close'));
  close.title = say('close');
  const sky = $('.rain-choice select');
  $('.rain-choice').hidden = !rain;
  $('.rain-choice span').textContent = say('rainChoice');
  for (const value of ['', ...rainChoices]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = say('rain_' + value);
    sky.append(option);
  }
  const coverLabel = $('.weather-snow span'), coverValue = $('.weather-snow output');
  let estimateTimer;
  function showCover() {
    const simulated = weather.simulatedSnow !== null;
    const label = say(simulated ? 'simulatedCover' : 'snowAmount');
    if (coverLabel.textContent !== label) coverLabel.textContent = label;
    const percent = String(Math.round(weather.surface * 100));
    if (range.value !== percent) range.value = percent;
    if (coverValue.textContent !== percent + '%') coverValue.textContent = percent + '%';
  }
  function stopPreviewCover() {
    if (rain?.choice === 'settling') rain.choose('snow');
    if (rain?.choice === 'thaw') rain.choose('drying');
  }
  sky.addEventListener('change', () => { rain?.choose(sky.value); render(); });
  $('#weather-manual-heading').textContent = say('manualHeading');
  $('.weather-seasons legend').textContent = say('season');
  const seasonInputs = ['calendar', ...SEASONS].map(name => {
    const label = document.createElement('label');
    label.innerHTML = `<input type="radio" name="weather-season" value="${name}"><span>${say(name)}</span>`;
    $('.weather-seasons').append(label);
    return label.querySelector('input');
  });

  function render() {
    const manual = manualWeather();
    const view = weatherView({live: liveWeather(), mode: weatherMode(), manual, pinned, now: now(), night: isNight(now()),
      snow: weather.snow});
    sky.value = rain?.choice ?? '';
    $('.weather-drawn').textContent = say('drawn');
    if (sky.value) {
      view.manual = true;
      view.mode = say('modeManual');
      view.why = say('rainPreview', {name: say('rain_' + sky.value)});
      view.label = say('buttonManual');
      const current = view.rows.find(row => row.label === say('now'));
      if (current) current.label = say('reportNow');
      view.icon = {light: 'rain', heavy: 'rain', windy: 'rain', cloudy: 'cloudy', fog: 'fog',
        snow: 'snow', flurry: 'snow', settling: 'snow', storm: 'thunderstorm', sleet: 'sleet'}[sky.value] ?? 'clear';
    }
    if (view.icon === 'thunderstorm') $('.weather-drawn').textContent = say('stormNote');
    showCover();
    button.querySelector('.weather-icon').innerHTML = iconSvg(view.icon, view.night);
    button.querySelector('.weather-temperature').textContent = view.temperature ?? '';
    button.dataset.manual = String(view.manual);
    button.dataset.temperature = String(view.temperature !== null);
    button.setAttribute('aria-label', view.label);
    button.title = view.label.replace(/\. .*$/, '');
    $('.weather-mode strong').textContent = view.mode;
    $('.weather-mode span').textContent = view.why ?? '';
    $('.weather-rows').replaceChildren(...view.rows.flatMap(row => {
      const term = document.createElement('dt'), value = document.createElement('dd');
      term.textContent = row.label;
      value.textContent = row.value + (row.detail ? `, ${row.detail}` : '');
      if (row.age) value.append(Object.assign(document.createElement('small'), {textContent: row.age}));
      if (row.mark) value.append(Object.assign(document.createElement('sup'), {textContent: String(row.mark)}));
      return [term, value];
    }));
    $('.weather-sources').replaceChildren(...view.sources.map(source => {
      const item = document.createElement('li');
      if (source.mark) item.append(Object.assign(document.createElement('sup'), {textContent: String(source.mark)}));
      item.append(`${source.name} · ${source.kind} · ${source.age}`);
      if (source.attribution) {
        const credit = /^https?:\/\//.test(source.url) ? Object.assign(document.createElement('a'),
          {href: source.url, target: '_blank', rel: 'noopener noreferrer'}) : document.createElement('span');
        credit.textContent = source.attribution;
        item.append(document.createElement('br'), credit);
      }
      return item;
    }));
    $('.weather-sources').hidden = !view.sources.length;
    $('.weather-rows').hidden = !view.rows.length;
    const chosen = seasons?.chosen?.() ?? null;
    for (const input of seasonInputs) input.checked = input.value === (chosen ?? 'calendar');
    back.textContent = view.backLabel;
    back.hidden = !view.manual;
  }

  function open() {
    panel.show();
    estimateTimer = timers.setInterval?.(showCover, 500);
    button.setAttribute('aria-expanded', 'true');
    render();
    onLayout();
    $('#weather-title').focus({preventScroll: true});
  }
  function shut({focus = true} = {}) {
    if (!panel.open) return;
    panel.close();
    timers.clearInterval?.(estimateTimer);
    button.setAttribute('aria-expanded', 'false');
    onLayout();
    if (focus) button.focus({preventScroll: true});
  }
  button.addEventListener('click', () => panel.open ? shut() : open());
  close.addEventListener('click', () => shut());
  panel.addEventListener('keydown', event => {
    event.stopPropagation();   // the map's keys (N, +, −) stay with the map
    if (event.key === 'Escape') { event.preventDefault(); shut(); }
  });
  for (const input of seasonInputs) {
    input.addEventListener('change', () => {
      const season = input.value === 'calendar' ? null : input.value;
      stopPreviewCover();
      seasons?.choose?.(season);
      const manual = manualWeather();
      setManualWeather({snow: manual?.snow ?? null, season});
    });
  }
  range.addEventListener('input', () => {
    const snow = Number(range.value) / 100;
    stopPreviewCover();
    setManualWeather({snow, season: manualWeather()?.season ?? null});
  });
  back.addEventListener('click', () => {
    rain?.choose('');
    seasons?.choose?.(null);
    setManualWeather(null);
    $('#weather-title').focus({preventScroll: true});
  });
  const unsubscribe = onWeatherState(render);
  // Ages move on by themselves.
  const ticker = timers.setInterval?.(render, 60000);
  render();
  return {
    button, panel, open, close: shut, render,
    stop() { timers.clearInterval?.(estimateTimer); unsubscribe(); timers.clearInterval?.(ticker); button.remove(); panel.remove(); },
  };
}
