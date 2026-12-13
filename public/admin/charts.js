/** The two charts, drawn as SVG. */
import { element, formatCount, formatDuration, svgElement, table } from './dom.js';

const HEIGHT = 200;
const MARGIN = { top: 8, right: 8, bottom: 24, left: 50 };
const PLOT_HEIGHT = HEIGHT - MARGIN.top - MARGIN.bottom;
const BASELINE = MARGIN.top + PLOT_HEIGHT;

const HOUR_SECONDS = 60 * 60;
const DAY_SECONDS = 24 * HOUR_SECONDS;

/** Log entries over time: one column per time step, stacked by level. */
export function drawActivity(container, timeline, bucketSeconds) {
  drawChart(container, timeline, bucketSeconds, {
    label: 'Log entries over time',
    series: [
      { name: 'Info', field: 'info', color: 'blue' },
      { name: 'Warnings', field: 'warn', color: 'warn' },
      { name: 'Errors', field: 'error', color: 'error' },
    ],
    format: formatCount,
    highest: (step) => step.info + step.warn + step.error,
    isEmpty: (step) => step.info + step.warn + step.error === 0,
    emptyText: 'No log entries in this period.',
    drawMarks: drawColumns,
  });
}

/** Response times over time: what half and 95% of the requests stayed under. */
export function drawResponseTime(container, timeline, bucketSeconds) {
  drawChart(container, timeline, bucketSeconds, {
    label: 'Response time over time',
    series: [
      { name: '50% of requests under', field: 'p50', color: 'blue' },
      { name: '95% of requests under', field: 'p95', color: 'orange' },
    ],
    hasLines: true,
    format: formatDuration,
    highest: (step) => step.p95 ?? 0,
    isEmpty: (step) => step.p95 === null,
    emptyText: 'No requests in this period.',
    drawMarks: drawLines,
  });
}

/** Everything the charts share: legend, axes, hover and arrow keys, the table. */
function drawChart(container, timeline, bucketSeconds, chart) {
  container.resizeObserver?.disconnect();
  const filledSteps = timeline.filter((step) => !chart.isEmpty(step));
  if (filledSteps.length === 0) {
    container.replaceChildren(element('p', { class: 'muted empty' }, chart.emptyText));
    return;
  }

  const legend = chart.series.map(({ name, color }) =>
    element('span', {}, colorKey(color, chart.hasLines), name),
  );
  const plot = element('div', { class: 'plot' });
  const columns = [
    { title: 'Time', cell: (step) => formatStep(step, bucketSeconds) },
    ...chart.series.map(({ name, field }) => ({
      title: name,
      number: true,
      cell: (step) => chart.format(step[field]),
    })),
  ];
  const isTableOpen = container.querySelector('details')?.open; // keep it open on a refresh
  container.replaceChildren(
    element('div', { class: 'legend' }, ...legend),
    plot,
    element(
      'details',
      { class: 'as-table', open: isTableOpen },
      element('summary', {}, 'Show as table'),
      element('div', {}, table(columns, filledSteps)),
    ),
  );

  // Drawn now, and again whenever the width changes.
  let drawnWidth;
  container.resizeObserver = new ResizeObserver(() => {
    if (plot.clientWidth === 0 || plot.clientWidth === drawnWidth) return;
    drawnWidth = plot.clientWidth;
    drawPlot(plot, timeline, bucketSeconds, chart);
  });
  container.resizeObserver.observe(plot);
}

function colorKey(color, isLine) {
  return element('i', { class: `key fill-${color}${isLine ? ' line' : ''}` });
}

function drawPlot(plot, timeline, bucketSeconds, chart) {
  const width = plot.clientWidth;
  const ticks = axisTicks(Math.max(...timeline.map(chart.highest)));
  const highestTick = ticks.at(-1);
  const scale = {
    stepWidth: (width - MARGIN.left - MARGIN.right) / timeline.length,
    center: (index) => MARGIN.left + (index + 0.5) * scale.stepWidth,
    y: (value) => BASELINE - (value / highestTick) * PLOT_HEIGHT,
  };

  const hoverLayer = svgElement('g');
  const svg = svgElement(
    'svg',
    {
      viewBox: `0 0 ${width} ${HEIGHT}`,
      tabindex: 0,
      role: 'img',
      'aria-label': `${chart.label}. The values are also in the table below.`,
    },
    ...drawAxes(ticks, timeline, bucketSeconds, chart, scale, width),
    hoverLayer,
    ...chart.drawMarks(timeline, chart.series, scale),
  );
  const tooltip = element('div', { class: 'tooltip', hidden: true });
  plot.replaceChildren(svg, tooltip);

  // ── Hover and arrow keys: show the values of one time step ──
  let selected; // its index

  function select(index) {
    selected = Math.max(0, Math.min(timeline.length - 1, index));
    const x = scale.center(selected);
    hoverLayer.replaceChildren(
      chart.hasLines
        ? svgElement('line', { class: 'crosshair', x1: x, x2: x, y1: MARGIN.top, y2: BASELINE })
        : svgElement('rect', {
            class: 'hover-band',
            x: x - scale.stepWidth / 2,
            y: MARGIN.top,
            width: scale.stepWidth,
            height: PLOT_HEIGHT,
          }),
    );

    const rows = chart.series.map(({ name, field, color }) =>
      element(
        'div',
        { class: 'row' },
        colorKey(color, true),
        element('strong', {}, chart.format(timeline[selected][field])),
        element('span', {}, name),
      ),
    );
    tooltip.replaceChildren(
      element('div', { class: 'muted' }, formatStep(timeline[selected], bucketSeconds)),
      ...rows.reverse(), // in the order of the stack, top first
    );
    tooltip.hidden = false;
    const fitsRight = x + 12 + tooltip.offsetWidth <= width;
    tooltip.style.left = `${fitsRight ? x + 12 : Math.max(0, x - 12 - tooltip.offsetWidth)}px`;
  }

  function clearSelection() {
    selected = undefined;
    hoverLayer.replaceChildren();
    tooltip.hidden = true;
  }

  svg.addEventListener('pointermove', (event) => {
    const x = event.clientX - svg.getBoundingClientRect().left;
    select(Math.floor((x - MARGIN.left) / scale.stepWidth));
  });
  svg.addEventListener('pointerleave', clearSelection);
  svg.addEventListener('blur', clearSelection);
  svg.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') return clearSelection();
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const isRight = event.key === 'ArrowRight';
    if (selected === undefined) select(isRight ? 0 : timeline.length - 1);
    else select(selected + (isRight ? 1 : -1));
  });
}

function drawAxes(ticks, timeline, bucketSeconds, chart, scale, width) {
  const shapes = [];
  for (const tick of ticks) {
    const y = scale.y(tick);
    shapes.push(
      svgElement('line', {
        class: tick === 0 ? 'axis-line' : 'grid-line',
        x1: MARGIN.left,
        x2: width - MARGIN.right,
        y1: y,
        y2: y,
      }),
      svgElement(
        'text',
        { x: MARGIN.left - 8, y: y + 4, 'text-anchor': 'end' },
        tick === 0 ? '0' : chart.format(tick),
      ),
    );
  }

  // Time labels, at least 70 pixels apart. With 6-hour steps only days are labeled.
  const stepsPerLabel = bucketSeconds > HOUR_SECONDS && bucketSeconds < DAY_SECONDS ? 4 : 1;
  const firstDay = timeline.findIndex(({ time }) => new Date(time).getHours() < 6);
  const start = stepsPerLabel === 1 ? 0 : Math.max(0, firstDay);
  const every = stepsPerLabel * Math.ceil(70 / (stepsPerLabel * scale.stepWidth));
  for (let index = start; index < timeline.length; index += every) {
    const x = scale.center(index);
    if (x > width - 22) break; // it would be cut off
    const date = new Date(timeline[index].time);
    shapes.push(
      svgElement(
        'text',
        { x, y: HEIGHT - 6, 'text-anchor': 'middle' },
        (bucketSeconds <= HOUR_SECONDS ? TIME : DATE).format(date),
      ),
    );
  }
  return shapes;
}

function drawColumns(timeline, series, scale) {
  const width = Math.min(24, Math.max(2, scale.stepWidth - 2));
  return timeline.flatMap((step, index) => {
    const x = scale.center(index) - width / 2;
    const levels = series.filter(({ field }) => step[field] > 0);
    let bottom = BASELINE;
    return levels.map(({ field, color }, position) => {
      // Even a single entry stays visible (2 pixels).
      const height = Math.max(2, BASELINE - scale.y(step[field]) - (position > 0 ? 2 : 0));
      const top = bottom - height;
      const isTop = position === levels.length - 1;
      const r = isTop ? Math.min(4, width / 2, height) : 0; // rounded top corners
      const d =
        `M${x},${bottom}V${top + r}q0,${-r} ${r},${-r}` +
        `h${width - 2 * r}q${r},0 ${r},${r}V${bottom}z`;
      bottom = top - 2; // a 2 pixel gap between the levels
      return svgElement('path', { class: `fill-${color}`, d });
    });
  });
}

function drawLines(timeline, series, scale) {
  return series.flatMap(({ field, color }) => {
    const hasValue = (index) => typeof timeline[index]?.[field] === 'number';
    let d = '';
    const dots = [];
    timeline.forEach((step, index) => {
      if (!hasValue(index)) return; // no requests: a gap in the line
      const [x, y] = [scale.center(index), scale.y(step[field])];
      d += `${hasValue(index - 1) ? 'L' : 'M'}${x},${y}`;
      // Nothing on either side: there is no line to see, so show a dot.
      if (!hasValue(index - 1) && !hasValue(index + 1)) {
        dots.push(svgElement('circle', { class: `dot fill-${color}`, cx: x, cy: y, r: 5 }));
      }
    });
    return [svgElement('path', { class: `curve stroke-${color}`, d }), ...dots];
  });
}

/** Round whole numbers from 0 to at least `highest`, e.g. 0, 20, 40, 60. */
function axisTicks(highest) {
  const top = Math.max(highest, 1);
  const power = 10 ** Math.floor(Math.log10(top / 4));
  const niceStep = [1, 2, 5, 10].find((n) => n * power >= top / 4) * power;
  const step = Math.max(1, niceStep);
  return Array.from({ length: Math.ceil(top / step) + 1 }, (_, i) => i * step);
}

const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

/** "11 Dec, 14:00–15:00" */
function formatStep({ time }, bucketSeconds) {
  const start = new Date(time);
  if (bucketSeconds >= DAY_SECONDS) return DATE.format(start);
  const end = new Date(start.getTime() + bucketSeconds * 1000);
  return `${DATE.format(start)}, ${TIME.format(start)}–${TIME.format(end)}`;
}
