/** Student station entry point: plan, check the radio, receive, and save. */
import '@meteor/ui/style.css';
import '@meteor/ui/fonts.css';
import '@meteor/ui/capture.css';
import '@meteor/ui/signal.css';
import { CapturePanel } from '@meteor/capture/panel';
import type { CaptureRecord } from '@meteor/capture/model';
import replayUrl from '@meteor/data/replay.cadu?url';
import notices from '../../THIRD_PARTY_NOTICES.txt?raw';
import { SUNRISE, SCHOOL_TIMEZONE, type ReceptionWindow } from '@meteor/core/models';
import { errorMessage } from '@meteor/core/errors';
import {
  initialSnapshot,
  refreshSnapshot,
  snapshotOrbits,
  parseSnapshot,
} from '@meteor/orbit/catalog';
import { orbitAgeDays, positionAt, predictPasses } from '@meteor/orbit/propagation';
import { BELL_PERIODS, TIMETABLE_SOURCE } from '@meteor/timetable/school';
import {
  DEFAULT_MATCH,
  matchPasses,
  parseSchoolDates,
  preserveReceptionWindow,
} from '@meteor/timetable/matching';
import { EarthMap, type MapView } from '@meteor/map/earth';
import { SkyPlot } from '@meteor/map/sky';
import { countdown, dopplerHz, passPhase, passTrack } from '@meteor/orbit/tracking';
import {
  Receiver,
  type ReceiverEvent,
  type ReceiverInfo,
} from '@meteor/radio/receiver';
import { exportCalendar } from '@meteor/exports/observation';
import { SpectrumView } from '@meteor/radio/spectrum-view';
import { AudioView } from '@meteor/radio/audio-view';
import { ImageView } from '@meteor/ui/image-view';
import { compass, dayText, timeText, downloadBlob } from '@meteor/ui/format';
import { UsbSetupError } from '@meteor/radio/usb-connect';

const satIcon =
  '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="m7 6 5 5-6 6-5-5zm18 9 6 6-6 6-6-6zM14 9l9 9-8 8-9-9z" stroke="currentColor" stroke-width="1.6"/><path d="m20 5 7 7m-8-4 5 5M9 24l-5 5" stroke="currentColor" stroke-width="1.6"/></svg>';
const refreshIcon =
  '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** Rolling prediction horizon and the number of windows listed before "Show all". */
const PLAN_DAYS = 7;
const LIST_LIMIT = 12;
/** Predict from slightly in the past so a pass already overhead keeps its real rise. */
const PASS_LOOKBACK_MS = 30 * 60000;
const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <header class="site-header">
    <a class="brand" href="#plan">${satIcon}<span>Meteor</span></a>
    <span class="campus-name">VAS Sunrise</span>
    <nav aria-label="Main navigation">
      <button class="nav-link active" data-page="plan" aria-current="page">Plan</button>
      <button class="nav-link" data-page="receive">Receive</button>
    </nav>
    <button class="help-button" id="help-open" aria-label="Open station guide">Help</button>
  </header>
  <main>
    <section id="plan-page" aria-label="Pass planner">
      <h1 class="sr-only">Meteor pass planner</h1>
      <div class="plan-toolbar"><span id="school-clock"></span><span>School time · UTC+7</span></div>
      <div id="orbit-warning" class="notice" hidden role="status"></div>
      <div class="plan-grid">
        <article class="earth-card">
          <div class="map-header">
            <div class="segmented on-dark" role="group" aria-label="Map view">
              <button data-map-view="sunrise" aria-pressed="true">Sunrise</button>
              <button data-map-view="global" aria-pressed="false">Global</button>
            </div>
            <div class="map-time-controls">
              <div class="segmented on-dark" role="group" aria-label="Map time"><button id="map-now" aria-pressed="true">Live</button><button id="map-preview" aria-pressed="false">Pass preview</button></div>
              <button id="map-refresh" class="button outlined on-dark" aria-label="Refresh satellite positions and orbit data">${refreshIcon}<span>Refresh</span></button>
            </div>
          </div>
          <div class="map-update"><span id="map-mode">Live position</span><span id="map-cadence">Updates every 15 s</span></div>
          <div id="earth-map"></div>
          <div class="map-footer"><span><i class="legend-line sat-1"></i>M2-3</span><span><i class="legend-line sat-2"></i>M2-4</span><span class="map-key">Solid: last 35 min · Dashed: next 95 min</span></div>
          <div class="orbit-readouts" id="orbit-readouts"></div>
        </article>
        <article class="window-card" id="recommended" aria-label="Selected pass"></article>
      </div>
      <section class="week-section" aria-labelledby="week-title">
        <div class="section-heading"><div><h2 id="week-title">Upcoming passes</h2><p id="availability-summary"></p></div><button id="timetable-open" class="button outlined">Availability</button></div>
        <div id="pass-list" class="pass-list"></div>
      </section>
    </section>
    <section id="receive-page" aria-label="Receiver" hidden>
      <h1 class="sr-only">Receive Meteor</h1>
      <div id="browser-notice" class="notice" hidden></div>
      <div class="receiver-toolbar"><div class="segmented large" role="group" aria-label="Receiver mode"><button data-receiver-mode="meteor" aria-pressed="true">Satellite</button><button data-receiver-mode="fm" aria-pressed="false">Radio</button></div><span id="mode-hint">Meteor weather images</span></div>
      <div class="receive-grid">
        <article class="receiver-card" id="receiver-card" data-state="idle">
          <div class="tuner">
            <div class="tuner-heading"><span id="frequency-label">Center frequency</span><span id="signal-state" class="state-chip">Idle</span></div>
            <div class="frequency-readout"><strong id="frequency-value">137.900</strong><span id="frequency-unit">MHz</span></div>
            <div class="tuner-specs"><span id="modulation">OQPSK · 72 ksym/s</span><span id="sample-rate">288 kS/s</span></div>
          </div>
          <div class="receiver-body">
            <p id="frequency-note">Automatically checks 137.9 and 137.1 MHz.</p>
            <p id="antenna-plan" class="antenna-plan">Select a pass in Plan.</p>
            <div class="receiver-actions"><button id="meteor-start" class="button primary">Start live reception</button><button id="fm-start" class="button primary" hidden>Listen to 96.5 FM</button><button id="stop" class="button danger" hidden>Stop</button></div>
            <div class="receiver-status" role="status" aria-live="polite"><span id="status-dot" class="status-dot"></span><div><strong id="status-title">Ready</strong><p id="status-message">Connect your V3 and antenna, then start.</p></div></div>
            <p id="mode-note" class="fine-print">Keep this tab visible and the computer awake while receiving.</p>
          </div>
          <section class="signal-section" id="signal-section" aria-labelledby="signal-title">
            <div class="signal-header"><div><h2 id="signal-title">Live spectrum</h2><p>Measured radio power · frequency and waterfall</p></div><span class="monitor-state" id="spectrum-state" role="status">No samples</span></div>
            <div class="signal-plot-wrap"><canvas id="signal-plot" aria-label="Measured dBFS radio spectrum above, and recent radio power waterfall below; the middle guide is the tuned frequency"></canvas><div class="spectrum-legend"><span>Low</span><span class="spectrum-ramp" aria-hidden="true"></span><span>High power</span></div></div>
            <div class="signal-readouts" aria-label="Live spectrum measurements">
              <div><span>Strongest frequency</span><strong id="spectrum-peak">—</strong><small id="spectrum-peak-level">Peak · — dBFS</small></div>
              <div><span>Background</span><strong id="spectrum-floor">—</strong><small>Median · dBFS</small></div>
              <div><span>Above background</span><strong id="spectrum-contrast">—</strong><small>Relative · dB</small></div>
            </div>
            <div class="signal-detail"><span>Input level</span><meter id="signal-meter" min="0" max="1" value="0" aria-label="Radio input level"></meter><span id="signal-label">No samples</span></div>
            <p class="signal-caveat">A visible peak is not proof of a satellite signal. Decoded frames and image segments confirm recovery.</p>
            <div class="receiver-metrics"><div><span>Elapsed</span><strong id="elapsed-time">00:00</strong></div><div><span>Samples</span><strong id="sample-count">—</strong></div><div><span>Frame gaps</span><strong id="data-gaps">—</strong></div></div>
          </section>
        </article>
        <div class="output-stack">
          <article class="track-card" id="track-card" aria-labelledby="track-title">
            <div class="card-header"><h2 id="track-title">Satellite position</h2><span id="track-phase" class="track-phase">Select a pass in Plan</span></div>
            <div class="track-body">
              <div id="sky-plot" class="sky-plot"></div>
              <dl class="track-facts">
                <div><dt>Satellite</dt><dd id="track-name">—</dd></div>
                <div><dt>Elevation</dt><dd id="track-elevation">—</dd></div>
                <div><dt>Direction</dt><dd id="track-azimuth">—</dd></div>
                <div><dt>Peak</dt><dd id="track-peak">—</dd></div>
                <div><dt title="Frequency shift at 137.9 MHz from the satellite's motion">Doppler</dt><dd id="track-doppler">—</dd></div>
              </dl>
            </div>
            <p class="fine-print track-note">Calculated live on this computer from the orbit data. Stay on this page during the pass: hiding the tab stops reception.</p>
          </article>
          <article class="image-card" id="satellite-output">
            <div class="card-header"><h2>Weather image</h2><span id="image-source">No data</span></div>
            <div id="image-empty" class="image-empty"><div class="image-empty-art" aria-hidden="true"><svg viewBox="0 0 100 66" fill="none"><rect x="8" y="5" width="84" height="56" rx="5" stroke="currentColor" stroke-width="1.5" stroke-dasharray="4 4"/><path d="M9 25h82M9 43h82" stroke="currentColor" opacity=".4"/><path d="M28 47l15-15 11 10 12-16 14 21" stroke="currentColor" stroke-width="1.5" opacity=".75"/><circle cx="32" cy="21" r="5" stroke="currentColor" stroke-width="1.5"/></svg></div><h3 id="image-empty-heading">Image builds automatically</h3><p id="image-waiting">Meteor image packets will appear here as they are decoded. You can export a session even if no image is recovered.</p><span class="image-empty-note">No extra processing button is needed</span></div>
            <div id="canvas-wrap" hidden><canvas id="weather-image" aria-label="Decoded grayscale MSU-MR weather image"></canvas></div>
            <div class="image-stats"><span><strong id="frame-count">0</strong> frames</span><span><strong id="segment-count">0</strong> segments</span><span><strong id="image-height">—</strong> lines</span></div>
            <div class="image-actions"><label id="channel-label" hidden>Channel <select id="channel"></select></label><button id="save-image" class="button primary" disabled>Download image</button></div>
            <p class="fine-print image-caption" id="image-caption">The image is live output. Use Export session for the recording and reception report.</p>
          </article>
          <article class="radio-card" id="radio-output" hidden>
            <div class="card-header"><h2>Radio audio</h2><span>96.5 FM · Mono</span></div>
            <canvas id="audio-plot" aria-label="Waveform of received FM audio; empty until audio arrives"></canvas>
            <div class="radio-body"><label class="volume-label">Volume <input id="volume" type="range" min="0" max="100" value="35" /><output id="volume-value">35%</output></label><p>Hearing the local station confirms that your V3 and antenna are connected. Satellite reception does not need this check, and FM does not confirm a Meteor signal.</p></div>
          </article>
        </div>
      </div>
      <details class="advanced" id="receiver-tools"><summary>Open a recording or get USB help</summary><div class="advanced-content"><div><h3>Open a recording</h3><p>Reopen decoded frames (.cadu) or a raw tuning file (.cu8) from an exported session. Raw files are streamed at 288,000 samples/second; no whole-file memory load. Stop before opening another recording.</p><label class="file-label">File type <select id="recording-kind"><option value="replay">Meteor CADU frames</option><option value="iq-file">Raw IQ · CU8 · 288 kS/s</option></select></label><input id="recording-file" type="file" accept=".cadu,.cu8,.raw,.bin" /></div><div><h3>USB connection</h3><p>Use Chrome or Edge. Close any other app using the receiver (SDR#, SDR++, HDSDR).</p><section class="usb-windows" id="windows-usb-help" aria-labelledby="windows-usb-title"><h4 id="windows-usb-title">Windows: one-time driver setup</h4><p>The browser can only use the V3 through the WinUSB driver.</p><ol><li>Download Zadig from <a href="https://zadig.akeo.ie/" target="_blank" rel="noreferrer">zadig.akeo.ie</a> and open it.</li><li>Choose <strong>Options → List All Devices</strong>.</li><li>In the list, choose <strong>Bulk-In, Interface (Interface 0)</strong>. Not Interface 1.</li><li>Check the driver on the right says <strong>WinUSB</strong>, then press <strong>Replace Driver</strong> (or Install Driver).</li><li>Unplug the V3, plug it back in, and reload this page.</li></ol><p>This also replaces the TV-tuner driver Windows may install by itself. If reception drops part-way, turn off <strong>USB selective suspend</strong> in Power Options.</p></section><p>Mac usually needs no separate driver.</p></div></div></details>
      <details class="advanced" id="diagnostics"><summary>Diagnostics and sample data</summary><div class="advanced-content"><div><h3>Bundled sample replay</h3><p>This is a known test recording, not data from your antenna. It does not develop or process your live capture. Earlier sessions remain in Saved sessions.</p><button id="replay" class="button outlined">Run bundled sample (not live)</button></div></div></details>
    </section>
    <footer>
      <details class="orbit-info"><summary>Orbit data</summary><p id="orbit-source"></p><div class="data-actions"><button id="refresh-orbits" class="button text">Refresh</button><button id="export-orbits" class="button text">Export JSON</button></div></details>
      <a href="./meteor-station.html" download="meteor-station.html" id="download-app">Download HTML</a>
    </footer>
  </main>
  <dialog id="timetable-dialog" aria-labelledby="availability-title">
    <div class="dialog-header"><h2 id="availability-title">When can you go outside?</h2><form method="dialog"><button class="dialog-close" aria-label="Close without saving">×</button></form></div>
    <div class="dialog-body">
      <section aria-labelledby="periods-title"><h3 id="periods-title">School day</h3><p>Breaks are always included. Tick a lesson only if you are free then or have your teacher’s permission.</p><div id="lesson-options" class="day-list"></div><label class="switch-row"><span><strong>Any time (testing)</strong><span>Ignore bell times and weekends and list every pass, day or night. Days off still apply.</span></span><input id="any-time" type="checkbox" role="switch" class="switch" /></label></section>
      <section aria-labelledby="days-title"><h3 id="days-title">Days you cannot attend</h3><p>Holidays, trips or other days off.</p><div class="date-entry"><label class="field-label">Date<input id="excluded-date" type="date" /></label><button id="add-excluded-date" class="button outlined">Add day</button></div><p id="availability-error" role="alert" hidden></p><div id="excluded-date-list" class="date-list" aria-live="polite"></div></section>
      <details class="timetable-reference"><summary>How windows are matched</summary><p>Passes are predicted for a rolling ${PLAN_DAYS} days from now and recalculated every minute, so new days appear as time passes. Windows use the regular Monday–Friday Secondary bell times. Adjacent available periods are joined, with 5 minutes to set up and 3 minutes to pack away for the session. Sessions entirely within breaks come first. The planner lists ${LIST_LIMIT} windows at a time.</p><a href="${TIMETABLE_SOURCE}" target="_blank" rel="noreferrer">View the Secondary bell times</a></details>
    </div>
    <div class="dialog-actions"><span>Saved on this device</span><button id="cancel-timetable" class="button text">Cancel</button><button id="save-timetable" class="button primary">Save</button></div>
  </dialog>
  <dialog id="help-dialog" aria-labelledby="help-title">
    <div class="dialog-header"><h2 id="help-title">Station guide</h2><form method="dialog"><button class="dialog-close" aria-label="Close station guide">×</button></form></div>
    <div class="dialog-body">
      <ol class="guide-list"><li>Select a pass. Use Sunrise for the regional path or Global for the full orbit.</li><li>Connect your V3 and antenna. Radio mode offers an optional 96.5 FM check.</li><li>Start satellite reception before the pass. Stay outside with a clear view of the sky and keep this tab visible.</li><li>Images build automatically. Stop, then use Export session to choose a file location, even when no image was recovered. Earlier sessions remain in Saved sessions on this device.</li></ol>
      <details><summary>Reception and testing</summary><p id="validation-summary">Recorded images and generated OQPSK decoding are tested. Live V3 reception is pending. Hearing FM confirms the radio path; Meteor also needs a suitable antenna and an active transmitter.</p></details>
      <details><summary>Orbit data and offline use</summary><p>The hosted station refreshes its orbit data. Downloaded copies can import an updated JSON file. Predictions are flagged after seven days and disabled after fourteen.</p><input id="orbit-file" type="file" accept="application/json,.json" /></details>
      <p class="fine-print">CelesTrak · satellite.js · Natural Earth · Web RTL-SDR · MeteorDemod · libcorrect · jpeg-js. <a href="./THIRD_PARTY_NOTICES.txt" target="_blank">Licenses and sources</a></p>
    </div>
  </dialog>
  <div id="toast" class="toast" role="status" hidden></div>`;

const element = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;
let snapshot = initialSnapshot();
let orbits = snapshotOrbits(snapshot);
let windows: ReceptionWindow[] = [];
let selected: ReceptionWindow | null = null;
let previewAt: number | null = null;
let lessons: string[] = [];
let excludedDateDraft: string[] = [];
let sessionStarted: number | null = null;
let sampleCount = 0;
let excludedDates: string[] = [];
let anyTime = false;
let showAllWindows = false;
let capturedFrames = new ArrayBuffer(0);
let capturePanel: CapturePanel | null = null;
let imageGeneration = 0;
let pendingAction = 0;
let lastError = '';
let toastTimer: ReturnType<typeof setTimeout>;
try {
  const saved = JSON.parse(localStorage.getItem('meteor.availability.v1') ?? '{}');
  if (Array.isArray(saved.lessons))
    lessons = saved.lessons.filter((id: unknown) =>
      BELL_PERIODS.some((period) => period.id === id && period.kind === 'lesson'),
    );
  anyTime = saved.anyTime === true;
  if (Array.isArray(saved.excludedDates))
    excludedDates = saved.excludedDates.filter((day: unknown) => {
      try {
        return typeof day === 'string' && parseSchoolDates(day).length === 1;
      } catch {
        return false;
      }
    });
} catch {
  /* Defaults remain available when local storage is unavailable. */
}
const map = new EarthMap(element('earth-map'));
const sky = new SkyPlot(element('sky-plot'));
let trackedPassId: string | null = null;
const spectrum = new SpectrumView(element<HTMLCanvasElement>('signal-plot'));
let spectrumHasSamples = false;
function clearSpectrumReadout(state: string): void {
  spectrumHasSamples = false;
  element('signal-section').dataset.monitor = 'idle';
  element('spectrum-state').textContent = state;
  element('spectrum-peak').textContent = '—';
  element('spectrum-peak-level').textContent = 'Peak · — dBFS';
  element('spectrum-floor').textContent = '—';
  element('spectrum-contrast').textContent = '—';
}
const audioView = new AudioView(element<HTMLCanvasElement>('audio-plot'));
const imageView = new ImageView(
  element<HTMLCanvasElement>('weather-image'),
  element<HTMLSelectElement>('channel'),
);
const mapTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: SCHOOL_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
document.querySelectorAll<HTMLButtonElement>('[data-map-view]').forEach((button) => {
  button.onclick = () => {
    map.setView(button.dataset.mapView as MapView);
    document
      .querySelectorAll('[data-map-view]')
      .forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    updateMap();
  };
});

function toast(message: string): void {
  clearTimeout(toastTimer);
  const layer = document.querySelector('dialog[open]') ?? document.body;
  layer.append(element('toast'));
  element('toast').textContent = message;
  element('toast').hidden = false;
  toastTimer = setTimeout(() => {
    element('toast').hidden = true;
  }, 7000);
}
function showPage(page: string): void {
  element('plan-page').hidden = page !== 'plan';
  element('receive-page').hidden = page !== 'receive';
  document.querySelectorAll<HTMLButtonElement>('[data-page]').forEach((button) => {
    const active = button.dataset.page === page;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
document
  .querySelectorAll<HTMLButtonElement>('[data-page]')
  .forEach((button) => (button.onclick = () => showPage(button.dataset.page!)));
document.querySelector<HTMLAnchorElement>('.brand')!.onclick = (event) => {
  event.preventDefault();
  showPage('plan');
};

function updateMap(): void {
  const stale = orbits.some(
    (orbit) => orbitAgeDays(orbit) > 14 || orbitAgeDays(orbit) < -1,
  );
  const time = stale
    ? Math.max(...orbits.map((orbit) => orbit.epoch))
    : (previewAt ?? Date.now());
  map.render(orbits, SUNRISE, time, previewAt ? selected?.pass : undefined);
  element('map-mode').textContent = stale
    ? `Saved orbit model · ${dayText(time)}`
    : previewAt
      ? `Preview · ${dayText(time)}, ${timeText(time)}`
      : `Live position · ${mapTime.format(time)}`;
  element('map-cadence').textContent = stale
    ? 'Refresh orbit data'
    : previewAt
      ? 'Fixed pass time'
      : 'Updates every 15 s';
  element('map-now').setAttribute('aria-pressed', String(previewAt === null));
  element('map-preview').setAttribute('aria-pressed', String(previewAt !== null));
  element<HTMLButtonElement>('map-preview').disabled = selected === null || stale;
  element('orbit-readouts').innerHTML = orbits
    .map((orbit) => {
      const p = positionAt(orbit, time, SUNRISE);
      return `<div><span>${orbit.name}</span><strong>${p.elevation > 0 ? `${Math.round(p.elevation)}° above Sunrise` : 'Below horizon'}</strong><small>${Math.round(p.altitudeKm)} km altitude</small></div>`;
    })
    .join('');
}

function selectWindow(window: ReceptionWindow, preview = true): void {
  selected = window;
  previewAt = preview
    ? Math.max(window.receiveFrom, Math.min(window.pass.peak, window.receiveUntil))
    : null;
  const direction = `${compass(window.pass.startAzimuth)} → ${compass(window.pass.endAzimuth)}`;
  element('recommended').innerHTML =
    `<div class="recommend-top"><h2>Selected pass</h2><span class="chip ${window.kind}">${window.kind === 'break' ? 'Break' : window.kind === 'lesson' ? 'Free period' : 'Any time'}</span></div>
    <p class="window-date">${dayText(window.receiveFrom)} · ${window.label}</p>
    <p class="window-time">${timeText(window.receiveFrom)}–${timeText(window.receiveUntil)}</p>
    <dl class="pass-facts"><div><dt>Satellite</dt><dd>${window.pass.name.replace('Meteor ', '')}</dd></div><div><dt>Height</dt><dd>${Math.round(window.maxElevation)}°</dd></div><div><dt>Usable</dt><dd>${Math.floor(window.usableMinutes)} min</dd></div><div><dt>Path</dt><dd>${direction}</dd></div></dl>
    <ol class="session-times"><li><span>Set up</span><strong>${window.setupLate ? 'Now' : timeText(window.setupAt)}</strong></li><li><span>Receive</span><strong>${timeText(window.receiveFrom)}</strong></li><li><span>Pack away by</span><strong>${timeText(window.packedBy)}</strong></li></ol>
    ${window.setupLate ? `<p class="window-note late">${Date.now() >= window.pass.start ? 'This pass is already up.' : 'This pass rises before the usual 5-minute setup.'} Start reception now if your antenna is ready.</p>` : window.completePass ? '' : '<p class="window-note">Partial pass: reception is limited by your availability.</p>'}
    <button class="button primary full" id="prepare">Prepare receiver</button><button class="button text" id="calendar">Add to calendar</button>`;
  element('prepare').onclick = () => {
    setReceiverMode('meteor');
    showPage('receive');
  };
  element('calendar').onclick = () => exportCalendar(window);
  element('antenna-plan').textContent =
    `${dayText(window.receiveFrom)} · Set up ${window.setupLate ? 'now' : timeText(window.setupAt)} · Receive ${timeText(window.receiveFrom)}–${timeText(window.receiveUntil)} · ${direction}`;
  document
    .querySelectorAll('[data-pass]')
    .forEach((row) =>
      row.classList.toggle(
        'selected',
        row.getAttribute('data-pass') === window.pass.id,
      ),
    );
  updateMap();
  updateTracking();
}

/** Live position of the selected pass's satellite, for the Receive page. */
function updateTracking(): void {
  const pass = selected?.pass ?? null;
  const orbit = pass && orbits.find((item) => item.norad === pass.norad);
  if (!pass || !orbit) {
    trackedPassId = null;
    sky.setTrack([], null);
    sky.setPosition(null);
    element('track-phase').textContent = 'Select a pass in Plan';
    for (const id of ['track-name', 'track-elevation', 'track-azimuth', 'track-peak', 'track-doppler'])
      element(id).textContent = '—';
    return;
  }
  const now = Date.now();
  try {
    if (trackedPassId !== pass.id) {
      trackedPassId = pass.id;
      const peak = positionAt(orbit, pass.peak, SUNRISE);
      sky.setTrack(passTrack(orbit, SUNRISE, pass), {
        time: pass.peak,
        azimuth: peak.azimuth,
        elevation: peak.elevation,
      });
      element('track-name').textContent = pass.name.replace('Meteor ', '');
      element('track-peak').textContent =
        `${Math.round(pass.maxElevation)}° at ${timeText(pass.peak)}`;
    }
    const position = positionAt(orbit, now, SUNRISE);
    sky.setPosition({ time: now, azimuth: position.azimuth, elevation: position.elevation });
    const phase = passPhase(pass, now);
    element('track-card').dataset.phase = phase.phase;
    element('track-phase').textContent =
      phase.phase === 'before'
        ? `Rises in ${countdown(phase.untilRise)}`
        : phase.phase === 'up'
          ? phase.untilPeak > 0
            ? `Up now · peak in ${countdown(phase.untilPeak)}`
            : `Up now · sets in ${countdown(phase.untilSet)}`
          : `Set ${countdown(phase.sinceSet)} ago · choose the next pass in Plan`;
    element('track-elevation').textContent =
      position.elevation >= 0
        ? `${position.elevation.toFixed(0)}°`
        : `Below horizon (${position.elevation.toFixed(0)}°)`;
    element('track-azimuth').textContent =
      `${compass(position.azimuth)} · ${position.azimuth.toFixed(0)}°`;
    const doppler = dopplerHz(orbit, SUNRISE, now, 137.9e6);
    element('track-doppler').textContent =
      phase.phase === 'up' ? `${doppler >= 0 ? '+' : '−'}${Math.abs(doppler / 1000).toFixed(1)} kHz` : '—';
  } catch (error) {
    element('track-phase').textContent = errorMessage(error);
  }
}

function rebuildPlan(): void {
  orbits = snapshotOrbits(snapshot);
  const now = Date.now();
  const age = Math.max(...orbits.map((orbit) => orbitAgeDays(orbit, now)));
  const warning = element('orbit-warning');
  warning.hidden = age <= 7 && age >= -1;
  warning.textContent =
    age > 14 || age < -1
      ? 'These orbital elements are too old or dated in the future. Refresh orbit data before planning a session.'
      : 'Orbit data is more than seven days old. Refresh before relying on these pass times.';
  const predicting = age <= 14 && age >= -1;
  const horizon = now + PLAN_DAYS * 86400000;
  const passes = predicting
    ? orbits.flatMap((orbit) =>
        predictPasses(orbit, SUNRISE, now - PASS_LOOKBACK_MS, horizon),
      )
    : [];
  windows = matchPasses(passes, orbits, SUNRISE, {
    ...DEFAULT_MATCH,
    allowedLessons: lessons,
    excludedDates,
    notBefore: now,
    anyTime,
  });
  const listed = showAllWindows ? windows : windows.slice(0, LIST_LIMIT);
  const listFooter =
    windows.length > LIST_LIMIT
      ? `<div class="pass-footer"><span>Showing ${listed.length} of ${windows.length} windows</span><button class="button text" id="toggle-all-passes">${showAllWindows ? 'Show fewer' : 'Show all'}</button></div>`
      : '';
  element('pass-list').innerHTML = windows.length
    ? `<div class="pass-head"><span>Day</span><span>Reception</span><span>School window</span><span>Satellite</span><span>Height</span><span></span></div>` +
      listed
        .map(
          (window, index) =>
            `<button class="pass-row" data-pass="${window.pass.id}" data-index="${index}" aria-label="Choose ${window.pass.name}, ${dayText(window.receiveFrom)}, ${timeText(window.receiveFrom)}"><span>${dayText(window.receiveFrom)}</span><strong>${timeText(window.receiveFrom)} – ${timeText(window.receiveUntil)}</strong><span><i class="window-dot ${window.kind}"></i>${window.label}${window.setupLate ? ' <em class="now-tag">Now</em>' : ''}</span><span>${window.pass.name}</span><span class="height-label">${Math.round(window.maxElevation)}°</span><span class="row-arrow" aria-hidden="true">›</span></button>`,
        )
        .join('') +
      listFooter
    : `<div class="no-passes"><p>${predicting ? `No passes match your availability between now and ${dayText(horizon)}.` : 'Predictions are paused until orbit data is refreshed.'}</p></div>`;
  document.getElementById('toggle-all-passes')?.addEventListener('click', () => {
    showAllWindows = !showAllWindows;
    rebuildPlan();
  });
  document
    .querySelectorAll<HTMLButtonElement>('[data-index]')
    .forEach(
      (button) =>
        (button.onclick = () => selectWindow(windows[Number(button.dataset.index)]!)),
    );
  const previous = preserveReceptionWindow(selected, windows);
  if (windows.length)
    selectWindow(previous || windows[0]!, previous ? previewAt !== null : false);
  else {
    selected = null;
    previewAt = null;
    element('recommended').innerHTML =
      `<h2>No matching pass</h2><p class="window-empty">No school window matches a pass in the next ${PLAN_DAYS} days. Add a free period in Availability or refresh orbit data.</p><button class="button outlined" id="empty-radio">Open receiver</button>`;
    element('empty-radio').onclick = () => showPage('receive');
    updateMap();
  }
  const freePeriods = lessons.length
    ? ` + ${lessons.length} free period${lessons.length === 1 ? '' : 's'}`
    : ' only';
  const daysOff = excludedDates.length
    ? ` · ${excludedDates.length} day${excludedDates.length === 1 ? '' : 's'} off`
    : '';
  const scope = anyTime ? 'Any time (testing)' : `Breaks${freePeriods}`;
  // Make the rolling horizon explicit: it moves forward every time the plan rebuilds.
  element('availability-summary').textContent = predicting
    ? `Next ${PLAN_DAYS} days, rolling to ${dayText(horizon)} · ${scope}${daysOff}`
    : `Predictions paused · ${scope}${daysOff}`;
  element('orbit-source').textContent =
    `CelesTrak elements: ${orbits.map((orbit) => `${orbit.name} ${dayText(orbit.epoch)}`).join(' · ')}. Campus position: 10.7385° N, 106.6975° E.`;
}

type ReceiverState = 'idle' | 'active' | 'stopped' | 'error';
/** One place for the visible session state: chip text, status dot and card styling. */
function setReceiverState(state: ReceiverState, label: string): void {
  element('receiver-card').dataset.state = state;
  element('signal-state').textContent = label;
}

function receiverButtons(busy: boolean): void {
  busy = busy || Boolean(capturePanel?.busy);
  for (const id of ['fm-start', 'meteor-start', 'replay'])
    element<HTMLButtonElement>(id).disabled = busy;
  element<HTMLButtonElement>('stop').hidden = !busy;
  document
    .querySelectorAll<HTMLButtonElement>('[data-receiver-mode]')
    .forEach((button) => {
      button.disabled = busy;
    });
  element<HTMLInputElement>('recording-file').disabled = busy;
  element<HTMLSelectElement>('channel').disabled = busy || imageView.channel === null;
  element<HTMLButtonElement>('save-image').disabled =
    busy || imageView.channel === null;
  capturePanel?.setControlsBusy(busy);
}

function onReceiverEvent(event: ReceiverEvent): void {
  if (event.type === 'spectrum') {
    const reading = spectrum.update(event.data);
    if (reading) {
      spectrumHasSamples = true;
      element('signal-section').dataset.monitor = 'live';
      const monitorLabel = receiver.info?.mode === 'iq-file' ? 'Recorded IQ' : 'Live samples';
      if (element('spectrum-state').textContent !== monitorLabel)
        element('spectrum-state').textContent = monitorLabel;
      const knownCenter = (receiver.info?.frequency ?? 0) > 0;
      element('spectrum-peak').textContent = knownCenter
        ? `${(reading.peakFrequencyHz / 1e6).toFixed(3)}`
        : `${reading.peakFrequencyHz >= 0 ? '+' : ''}${(reading.peakFrequencyHz / 1000).toFixed(1)}`;
      element('spectrum-peak-level').textContent = `${knownCenter ? 'MHz' : 'kHz offset'} · peak ${reading.peakDbfs.toFixed(0)} dBFS`;
      element('spectrum-floor').textContent = `${reading.baselineDbfs.toFixed(0)} dBFS`;
      element('spectrum-contrast').textContent = `+${reading.aboveFloorDb.toFixed(0)} dB`;
    }
  }
  if (event.type === 'audio') audioView.update(event.data);
  if (event.type === 'tuned') {
    updateInstrument(event.info);
    spectrum.reset('Waiting for samples on this channel');
    clearSpectrumReadout('Retuning');
  }
  if (event.type === 'status') element('status-message').textContent = event.message;
  if (event.type === 'started') {
    setReceiverMode(event.info.mode === 'fm' ? 'fm' : 'meteor', true);
    updateInstrument(event.info);
    spectrum.reset(
      event.info.mode === 'replay'
        ? 'Frame replay · no radio samples'
        : 'Waiting for radio samples',
    );
    clearSpectrumReadout(event.info.mode === 'replay' ? 'No radio samples in CADU' : 'Waiting for IQ');
    audioView.reset();
    sampleCount = 0;
    element<HTMLMeterElement>('signal-meter').value = 0;
    element('signal-label').textContent = 'Waiting for samples';
    element('elapsed-time').textContent = '00:00';
    sessionStarted = Date.now();
    setReceiverState(
      'active',
      event.info.mode === 'replay' || event.info.mode === 'iq-file'
        ? 'Playing recording'
        : 'Receiving',
    );
    element('sample-count').textContent = '—';
    element('data-gaps').textContent = '—';
    receiverButtons(true);
    lastError = '';
    element('status-title').textContent =
      event.info.mode === 'fm'
        ? '96.5 FM radio check'
        : event.info.mode === 'meteor'
          ? 'Receiving from your antenna'
          : 'Recorded data · browser decoding';
    if (event.info.mode === 'fm')
      receiver.volume(Number(element<HTMLInputElement>('volume').value) / 100);
    if (event.info.mode !== 'fm') {
      imageGeneration++;
      element('image-empty-heading').textContent = 'Scanning for image packets';
      element('image-waiting').textContent = 'Image lines appear automatically if Meteor frames decode. The recording remains exportable without an image.';
      capturedFrames = new ArrayBuffer(0);
      imageView.reset();
      element('channel-label').hidden = true;
      element('image-source').textContent =
        event.info.mode === 'meteor'
          ? 'Live receiver'
          : event.info.mode === 'replay'
            ? 'Recorded frames'
            : 'IQ file';
      element('image-empty').hidden = false;
      element('canvas-wrap').hidden = true;
      element('frame-count').textContent = '0';
      element('segment-count').textContent = '0';
      element('image-height').textContent = '—';
    }
  }
  if (event.type === 'ack') {
    sampleCount += event.level.samples;
    element('sample-count').textContent = sampleCount
      ? `${(sampleCount / 1e6).toFixed(2)} M`
      : '—';
    element('data-gaps').textContent =
      receiver.info?.mode === 'fm' ? '—' : event.gaps.toLocaleString();
    element<HTMLMeterElement>('signal-meter').value = event.level.rms;
    element('signal-label').textContent =
      receiver.info?.mode === 'replay'
        ? 'Recorded data'
        : event.level.clippedFraction > 0.02
          ? 'Input is clipping'
          : `${(20 * Math.log10(Math.max(1e-6, event.level.rms))).toFixed(1)} dBFS`;
    if (receiver.info?.mode !== 'fm') {
      element('frame-count').textContent = event.frames.toLocaleString();
      element('segment-count').textContent = event.segments.toLocaleString();
    }
    if (event.frames && receiver.info?.mode === 'meteor')
      element('status-title').textContent = 'Meteor data received';
  }
  if (event.type === 'image') {
    imageView.update(event.image);
    element('image-empty').hidden = true;
    element('canvas-wrap').hidden = false;
    element('image-height').textContent = `${event.image.height}`;
    element('segment-count').textContent = event.image.segments.toLocaleString();
    element('channel-label').hidden = false;
  }
  if (event.type === 'error') {
    lastError = event.message;
    element('status-title').textContent = 'Receiver error';
    element('status-message').textContent = event.message;
    setReceiverState('error', 'Error');
    toast(event.message);
  }
  if (event.type === 'stopped') {
    element('signal-section').dataset.monitor = 'idle';
    element('spectrum-state').textContent = spectrumHasSamples
      ? 'Last measured'
      : receiver.info?.mode === 'replay' ? 'No radio samples' : 'No IQ samples';
    if (imageView.channel === null && receiver.info?.mode !== 'fm') {
      element('image-empty-heading').textContent = 'No image recovered';
      element('image-waiting').textContent = 'The receiver did not decode a usable image. Check Your reception for radio samples and recovered frames, then export the session report.';
    }
    // Cancelling setup before "started" keeps the previous image and its archive.
    if (sessionStarted !== null && receiver.info?.mode !== 'fm') {
      capturedFrames = event.frames;
      element('frame-count').textContent = (
        capturedFrames.byteLength / 1024
      ).toLocaleString();
    }
    receiverButtons(false);
    updateElapsed();
    sessionStarted = null;
    if (lastError) setReceiverState('error', 'Error');
    else setReceiverState('stopped', 'Stopped');
    if (!lastError) {
      element('status-title').textContent =
        receiver.info?.mode === 'fm'
          ? 'Radio check finished'
          : imageView.channel !== null
            ? 'Image ready'
            : 'Reception stopped';
      element('status-message').textContent =
        receiver.info?.mode === 'fm'
          ? 'Audio confirms the radio path. Meteor reception needs a satellite pass.'
          : imageView.channel !== null
            ? 'Save the image and received data.'
            : 'No image data decoded in this session. Try during a pass with a clear sky view.';
    }
  }
  capturePanel?.handle(event);
}
const receiver = new Receiver(onReceiverEvent, (data, info) => {
  if (!capturePanel) throw new Error('The recording interface is not ready.');
  capturePanel.raw(data, info);
});
capturePanel = new CapturePanel({
  receiver,
  canvas: element<HTMLCanvasElement>('weather-image'),
  context: () => ({ observer: SUNRISE, plannedWindow: selected, orbitalElements: snapshot }),
  busy: receiverButtons,
  toast,
  frames: (frames) => {
    if (frames.byteLength > capturedFrames.byteLength) {
      capturedFrames = frames;
      element('frame-count').textContent = String(frames.byteLength / 1024);
    }
  },
  clear: () => {
    imageGeneration++;
    capturedFrames = new ArrayBuffer(0);
    imageView.reset();
    element('canvas-wrap').hidden = true;
    element('image-empty').hidden = false;
    element('channel-label').hidden = true;
    element('image-source').textContent = 'No session selected';
    element('image-empty-heading').textContent = 'Ready for reception';
    element('image-waiting').textContent = 'Start live reception or review another saved session.';
    receiverButtons(false);
  },
  review: reviewCapture,
});

async function reviewCapture(record: CaptureRecord, frames: ArrayBuffer): Promise<void> {
  const generation = ++imageGeneration;
  capturedFrames = frames;
  imageView.reset();
  element('image-empty').hidden = false;
  element('canvas-wrap').hidden = true;
  element('channel-label').hidden = true;
  element('image-empty-heading').textContent = 'No image recovered';
  element('image-waiting').textContent = 'No usable image was recovered in this session. Export session retains the radio recording and a report of what was captured.';
  element('frame-count').textContent = record.framesDecoded.toLocaleString();
  element('segment-count').textContent = record.imageSegments.toLocaleString();
  element('image-height').textContent = '—';
  setReceiverMode('meteor', true);
  updateInstrument(record.input);
  setReceiverState(record.errors.length ? 'error' : 'stopped', 'Saved session');
  spectrum.reset('Saved session · spectrum is live-only; export raw data to inspect it');
  clearSpectrumReadout('Saved session');
  if (!frames.byteLength) return;
  const [{ PacketAssembler }, { MeteorImage }] = await Promise.all([
    import('@meteor/decoder/packets'), import('@meteor/decoder/image'),
  ]);
  if (generation !== imageGeneration) return;
  const packets = new PacketAssembler();
  const image = new MeteorImage();
  const bytes = new Uint8Array(frames);
  for (let offset = 0; offset < bytes.length; offset += 1024)
    for (const packet of packets.push(bytes.subarray(offset, offset + 1024))) image.push(packet);
  const result = image.snapshot(record.image?.channel);
  if (result) onReceiverEvent({ type: 'image', image: result });
}
function updateElapsed(): void {
  if (sessionStarted === null) return;
  const seconds = Math.floor((Date.now() - sessionStarted) / 1000);
  element('elapsed-time').textContent =
    `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
function updateInstrument(info: ReceiverInfo): void {
  const recorded = info.mode === 'replay' || info.mode === 'iq-file';
  element('frequency-value').textContent =
    info.frequency > 0 ? (info.frequency / 1e6).toFixed(3) : 'Not recorded';
  element('frequency-value').classList.toggle('unknown', info.frequency <= 0);
  element('frequency-unit').hidden = info.frequency <= 0;
  element('sample-rate').textContent =
    info.mode === 'replay'
      ? 'CADU frames'
      : `${(info.sampleRate / 1000).toFixed(0)} kS/s`;
  element('antenna-plan').hidden = recorded || info.mode === 'fm';
  if (recorded) {
    element('frequency-note').textContent =
      info.mode === 'replay'
        ? 'Recorded image packets · no radio spectrum.'
        : 'Recorded IQ samples · center frequency was not supplied.';
    element('mode-note').textContent = 'Recording decoded on this computer.';
    if (info.mode === 'replay') element('modulation').textContent = 'Decoded packets';
  }
  spectrum.configure(info.frequency, info.sampleRate);
}
function setReceiverMode(mode: 'meteor' | 'fm', force = false): void {
  if (receiver.running && !force) return;
  const radio = mode === 'fm';
  document
    .querySelectorAll<HTMLButtonElement>('[data-receiver-mode]')
    .forEach((button) =>
      button.setAttribute('aria-pressed', String(button.dataset.receiverMode === mode)),
    );
  element('satellite-output').hidden = radio;
  element('track-card').hidden = radio;
  element('capture-summary').hidden = radio;
  element('radio-output').hidden = !radio;
  element('meteor-start').hidden = radio;
  element('fm-start').hidden = !radio;
  element('antenna-plan').hidden = radio;
  element('mode-hint').textContent = radio
    ? 'Optional receiver check'
    : 'Meteor weather images';
  element('frequency-note').textContent = radio
    ? 'Local FM station, fixed at 96.5 MHz.'
    : 'Automatically checks 137.9 and 137.1 MHz.';
  element('mode-note').textContent = radio
    ? 'Stops automatically after 60 seconds.'
    : 'Keep this tab visible and the computer awake while receiving.';
  element('modulation').textContent = radio ? 'Wide FM · Mono' : 'OQPSK · 72 ksym/s';
  if (!force) {
    updateInstrument({
      mode,
      frequency: radio ? 96500000 : 137900000,
      sampleRate: 288000,
      startedAt: '',
    });
    spectrum.reset('Start reception to view the signal');
    clearSpectrumReadout('No samples');
    audioView.reset();
    setReceiverState('idle', 'Idle');
    element('signal-label').textContent = 'No samples';
    element<HTMLMeterElement>('signal-meter').value = 0;
    element('sample-count').textContent = '—';
    element('data-gaps').textContent = '—';
    element('elapsed-time').textContent = '00:00';
    element('status-title').textContent = 'Ready';
    element('status-message').textContent = radio
      ? 'Connect your V3 and antenna, then listen.'
      : 'Connect your V3 and antenna, then start.';
  }
}
document
  .querySelectorAll<HTMLButtonElement>('[data-receiver-mode]')
  .forEach((button) => {
    button.onclick = () =>
      setReceiverMode(button.dataset.receiverMode as 'meteor' | 'fm');
  });

/** Open the USB help at the Windows driver steps after a driver-related failure. */
function showWindowsDriverHelp(): void {
  element<HTMLDetailsElement>('receiver-tools').open = true;
  const help = element('windows-usb-help');
  help.classList.add('highlight');
  help.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
async function run(action: () => Promise<void>): Promise<void> {
  if (receiver.running || capturePanel?.busy) return;
  receiverButtons(true);
  lastError = '';
  try {
    await action();
  } catch (error) {
    console.error('Station:', error);
    onReceiverEvent({ type: 'error', message: errorMessage(error) });
    receiverButtons(false);
    if (error instanceof UsbSetupError && error.driverHelp) showWindowsDriverHelp();
  }
}
element('fm-start').onclick = () => void run(() => receiver.startRadio('fm'));
element('meteor-start').onclick = () => void run(() => receiver.startRadio('meteor'));
element('stop').onclick = () => {
  pendingAction++;
  void receiver.stop('Stopped by user').catch((error) => toast(errorMessage(error)));
};
element<HTMLInputElement>('volume').oninput = (event) => {
  const volume = Number((event.target as HTMLInputElement).value);
  element('volume-value').textContent = `${volume}%`;
  receiver.volume(volume / 100);
};
element<HTMLSelectElement>('channel').onchange = (event) => {
  const channel = Number((event.target as HTMLSelectElement).value);
  const generation = imageGeneration;
  const captured = capturedFrames;
  if (receiver.running) receiver.channel(channel);
  else
    void Promise.all([
      import('@meteor/decoder/packets'),
      import('@meteor/decoder/image'),
    ])
      .then(([{ PacketAssembler }, { MeteorImage }]) => {
        if (generation !== imageGeneration) return;
        const packets = new PacketAssembler();
        const image = new MeteorImage();
        const frames = new Uint8Array(captured);
        for (let offset = 0; offset < frames.length; offset += 1024) {
          for (const packet of packets.push(frames.subarray(offset, offset + 1024)))
            image.push(packet);
        }
        const result = image.snapshot(channel);
        if (result) onReceiverEvent({ type: 'image', image: result });
      })
      .catch((error) => toast(errorMessage(error)));
};
element('replay').onclick = () =>
  void run(async () => {
    const action = ++pendingAction;
    capturePanel?.configure('sample', 'Bundled Meteor test recording');
    const response = await fetch(replayUrl);
    if (!response.ok) throw new Error('The bundled sample could not be loaded.');
    const data = await response.blob();
    if (action !== pendingAction) return;
    await receiver.replay(data);
  });
element<HTMLInputElement>('recording-file').onchange = (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const inferred = /\.cadu$/i.test(file.name) ? 'replay'
    : /\.cu8$/i.test(file.name) ? 'iq-file'
      : element<HTMLSelectElement>('recording-kind').value as 'replay' | 'iq-file';
  element<HTMLSelectElement>('recording-kind').value = inferred;
  capturePanel?.configure('imported', file.name);
  void run(() => receiver.replay(file, inferred));
  (event.target as HTMLInputElement).value = '';
};
element('save-image').onclick = () => {
  if (imageView.channel === null) return;
  const source = capturePanel?.source ?? 'unknown';
  const channel = imageView.channel;
  element<HTMLCanvasElement>('weather-image').toBlob((blob) => {
    if (blob) downloadBlob(blob, `meteor-${source}-channel-${channel}.png`);
    else toast('Could not export the image. The session data is still available.');
  }, 'image/png');
};
element('map-preview').onclick = () => {
  if (selected) selectWindow(selected);
};
element('map-now').onclick = () => {
  previewAt = null;
  updateMap();
};
element('help-open').onclick = () =>
  element<HTMLDialogElement>('help-dialog').showModal();
const licenseLink = document.querySelector<HTMLAnchorElement>(
  'a[href="./THIRD_PARTY_NOTICES.txt"]',
)!;
licenseLink.onclick = (event) => {
  event.preventDefault();
  downloadBlob(new Blob([notices], { type: 'text/plain' }), 'THIRD_PARTY_NOTICES.txt');
};
function renderExcludedDates(): void {
  element('excluded-date-list').replaceChildren();
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: SCHOOL_TIMEZONE,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    weekday: 'short',
  });
  for (const date of excludedDateDraft) {
    const row = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = formatter.format(new Date(`${date}T00:00:00+07:00`));
    const remove = document.createElement('button');
    remove.className = 'button text';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${label.textContent}`);
    remove.onclick = () => {
      excludedDateDraft = excludedDateDraft.filter((day) => day !== date);
      renderExcludedDates();
    };
    row.append(label, remove);
    element('excluded-date-list').append(row);
  }
  if (!excludedDateDraft.length)
    element('excluded-date-list').textContent = 'No days excluded.';
}
function addExcludedDate(required: boolean): boolean {
  const input = element<HTMLInputElement>('excluded-date');
  element('availability-error').hidden = true;
  if (!input.value && !required) return true;
  try {
    if (!input.value) throw new Error('Choose a date first.');
    const dates = parseSchoolDates(input.value);
    excludedDateDraft = [...new Set([...excludedDateDraft, ...dates])].sort();
    input.value = '';
    renderExcludedDates();
    return true;
  } catch (error) {
    element('availability-error').textContent = errorMessage(error);
    element('availability-error').hidden = false;
    input.focus();
    return false;
  }
}
element('add-excluded-date').onclick = () => {
  addExcludedDate(true);
};
element('timetable-open').onclick = () => {
  element('availability-error').hidden = true;
  // The whole day in bell order: breaks are fixed, lessons are opt-in free periods.
  element('lesson-options').innerHTML = BELL_PERIODS.map((period) =>
    period.kind === 'break'
      ? `<div class="day-row included"><span class="day-time">${period.from}–${period.until}</span><span class="day-label">${period.label}</span><span class="day-state">Included</span></div>`
      : `<label class="day-row"><span class="day-time">${period.from}–${period.until}</span><span class="day-label">${period.label}</span><input type="checkbox" value="${period.id}" ${lessons.includes(period.id) ? 'checked' : ''} /></label>`,
  ).join('');
  element<HTMLInputElement>('any-time').checked = anyTime;
  syncAnyTime();
  excludedDateDraft = [...excludedDates];
  element<HTMLInputElement>('excluded-date').value = '';
  renderExcludedDates();
  element<HTMLDialogElement>('timetable-dialog').showModal();
};
/** Any-time mode greys out the bell periods; lesson choices are kept for later. */
function syncAnyTime(): void {
  const on = element<HTMLInputElement>('any-time').checked;
  element('lesson-options').classList.toggle('disabled', on);
  element('lesson-options').setAttribute('aria-disabled', String(on));
  document
    .querySelectorAll<HTMLInputElement>('#lesson-options input')
    .forEach((input) => (input.disabled = on));
}
element('any-time').onchange = syncAnyTime;
element('cancel-timetable').onclick = () =>
  element<HTMLDialogElement>('timetable-dialog').close();
element('save-timetable').onclick = () => {
  if (!addExcludedDate(false)) return;
  lessons = [
    ...document.querySelectorAll<HTMLInputElement>('#lesson-options input:checked'),
  ].map((input) => input.value);
  excludedDates = [...excludedDateDraft];
  anyTime = element<HTMLInputElement>('any-time').checked;
  try {
    localStorage.setItem(
      'meteor.availability.v1',
      JSON.stringify({ lessons, excludedDates, anyTime }),
    );
  } catch {
    toast('Settings will last for this visit; this browser cannot save them.');
  }
  element<HTMLDialogElement>('timetable-dialog').close();
  rebuildPlan();
};
element('map-refresh').onclick = async () => {
  const button = element<HTMLButtonElement>('map-refresh');
  button.disabled = true;
  button.querySelector('span')!.textContent = 'Refreshing…';
  previewAt = null;
  updateMap();
  try {
    snapshot = await refreshSnapshot(snapshot);
    rebuildPlan();
  } catch (error) {
    toast(errorMessage(error));
  } finally {
    button.disabled = false;
    button.querySelector('span')!.textContent = 'Refresh';
  }
};
element('refresh-orbits').onclick = () =>
  void refreshSnapshot(snapshot)
    .then((value) => {
      snapshot = value;
      rebuildPlan();
      toast('Orbit catalogue loaded. Freshness is checked from the element epochs.');
    })
    .catch((error) => toast(errorMessage(error)));
element('export-orbits').onclick = () =>
  downloadBlob(
    new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }),
    'meteor-orbits.json',
  );
element<HTMLInputElement>('orbit-file').onchange = (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file)
    void file
      .text()
      .then((text) => {
        snapshot = parseSnapshot(JSON.parse(text));
        rebuildPlan();
        toast('Imported orbital elements.');
      })
      .catch((error) => toast(errorMessage(error)));
};
if (!Receiver.supported) {
  element('browser-notice').hidden = false;
  element('browser-notice').textContent =
    'For USB reception, open this station in Chrome or Edge on Mac or Windows. Planning and recorded-data replay work here.';
}
if (location.protocol === 'file:') element('download-app').hidden = true;
function clock(): void {
  updateElapsed();
  if (!element('receive-page').hidden) updateTracking();
  element('school-clock').textContent =
    `${dayText(Date.now())} · ${timeText(Date.now())}`;
}
clock();
rebuildPlan();
setInterval(clock, 1000);
setInterval(() => {
  if (!receiver.running && !element('plan-page').hidden) rebuildPlan();
}, 60000);
setInterval(() => {
  if (!element('plan-page').hidden) updateMap();
}, 15000);
/** Keep orbital elements current while the page stays open; failures stay silent. */
function autoRefresh(): void {
  void refreshSnapshot(snapshot)
    .then((value) => {
      if (value === snapshot) return;
      snapshot = value;
      if (!receiver.running) rebuildPlan();
    })
    .catch(() => {});
}
autoRefresh();
setInterval(autoRefresh, 3 * 3600000);
document.addEventListener('visibilitychange', () => {
  if (
    document.hidden &&
    receiver.running &&
    ['meteor', 'fm'].includes(receiver.info?.mode ?? '')
  ) {
    toast(
      'Reception stopped because the tab was hidden. Keep it visible during a pass.',
    );
    void receiver
      .stop('Tab hidden — keep the station visible during reception')
      .catch((error) => console.error('Stopping hidden receiver:', error));
  }
});

window.addEventListener('beforeunload', (event) => {
  if (receiver.running || capturePanel?.busy) {
    event.preventDefault();
    event.returnValue = '';
  }
});
