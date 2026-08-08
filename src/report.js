import { OK, EXDEV, UNWRITABLE, ERROR, UNKNOWN } from './probe.js';

/**
 * Text rendering.
 *
 * Output is deliberately pure ASCII. This tool is run most often on Windows, and
 * the legacy console still defaults to code page 437 where box-drawing characters
 * and em-dashes come out as mojibake. A diagnostic that looks broken undermines
 * the diagnosis.
 */

const CODES = {
  reset: '\u001B[0m',
  bold: '\u001B[1m',
  dim: '\u001B[2m',
  red: '\u001B[31m',
  green: '\u001B[32m',
  yellow: '\u001B[33m',
  cyan: '\u001B[36m',
};

export function makePainter(enabled) {
  if (!enabled) {
    const identity = (s) => String(s);
    return { bold: identity, dim: identity, red: identity, green: identity, yellow: identity, cyan: identity };
  }
  const wrap = (code) => (s) => `${code}${s}${CODES.reset}`;
  return {
    bold: wrap(CODES.bold),
    dim: wrap(CODES.dim),
    red: wrap(CODES.red),
    green: wrap(CODES.green),
    yellow: wrap(CODES.yellow),
    cyan: wrap(CODES.cyan),
  };
}

/** Colour is chosen per status; padding is applied before colouring so columns stay aligned. */
function paintStatus(status, paint) {
  switch (status) {
    case OK:
      return paint.green;
    case EXDEV:
      return paint.red;
    case UNWRITABLE:
    case ERROR:
      return paint.yellow;
    case UNKNOWN:
      return paint.dim;
    default:
      return (s) => s;
  }
}

function statusCell(location) {
  if (location.isProject) return '-';
  return location.status;
}

export function renderText(report, options = {}) {
  const paint = makePainter(options.color !== false);
  const quiet = options.quiet === true;
  const out = [];

  if (!quiet) {
    out.push(
      paint.bold('exdev-doctor') +
        paint.dim(
          `  ${report.mode} mode  |  ${report.platform}  |  node ${report.node}  |  ${report.durationMs}ms`,
        ),
    );
    out.push('');
    out.push(...renderTable(report, paint));
    out.push('');
  }

  const advisories = report.advisories ?? [];

  if (report.hazards.length === 0) {
    if (quiet) return '';
    out.push(
      paint.green('No hazards.') +
        (advisories.length
          ? ` ${advisories.length} cross-volume pair(s) found, none of them a problem (see ADVISORY).`
          : ' Every location can be renamed to and from the project root.'),
    );
    if (report.mode === 'infer') {
      out.push(
        paint.dim(
          '(inferred from device numbers, not measured -- re-run without --no-probe for a real answer)',
        ),
      );
    }
  } else {
    out.push(
      ...renderFindings('HAZARDS', report.hazards, paint, paint.red, {
        footer:
          'Any single rename can also be made safe by copying then deleting instead\n' +
          '(fs.cpSync + fs.rmSync, or `mv`, which already does this). Repointing the\n' +
          'directory is the better fix because it also restores hard-linking.',
      }),
    );
  }

  if (!quiet && advisories.length > 0) {
    out.push('');
    out.push(
      ...renderFindings('ADVISORY', advisories, paint, paint.yellow, {
        subtitle: 'Cross-volume, but expected on a machine with more than one drive. Exit code is unaffected.',
        label: 'Note:',
      }),
    );
  }

  const notes = report.notes.filter((n) => n.status !== UNKNOWN || report.mode === 'infer');
  if (notes.length > 0) {
    out.push('');
    out.push(...renderNotes(notes, paint));
  }

  return out.join('\n');
}

function renderTable(report, paint) {
  const rows = report.locations.map((location) => ({
    component: location.label,
    result: statusCell(location),
    device: location.device.label,
    path: location.path,
    annotation: annotationFor(location),
    status: location.isProject ? null : location.status,
  }));

  const widths = {
    component: Math.max(9, ...rows.map((r) => r.component.length)),
    result: Math.max(6, ...rows.map((r) => r.result.length)),
    device: Math.max(6, ...rows.map((r) => r.device.length)),
  };

  const lines = [];
  lines.push(
    paint.dim(
      'COMPONENT'.padEnd(widths.component) +
        '  ' +
        'RESULT'.padEnd(widths.result) +
        '  ' +
        'DEVICE'.padEnd(widths.device) +
        '  PATH',
    ),
  );

  for (const row of rows) {
    const colour = row.status ? paintStatus(row.status, paint) : paint.dim;
    lines.push(
      row.component.padEnd(widths.component) +
        '  ' +
        colour(row.result.padEnd(widths.result)) +
        '  ' +
        row.device.padEnd(widths.device) +
        '  ' +
        row.path +
        (row.annotation ? ' ' + paint.dim(row.annotation) : ''),
    );
  }

  return lines;
}

/** The "how did we find this, and what did we actually touch" annotation. */
function annotationFor(location) {
  const bits = [];
  const sources = location.sources.filter((s) => s !== 'project' && s !== 'cwd');
  if (sources.length) bits.push(sources.join(', '));
  if (location.symlink) bits.push(`symlink -> ${location.symlink.target}`);
  if (location.viaAncestor) bits.push(`does not exist yet; probed ${location.probedPath}`);
  return bits.length ? `(${bits.join('; ')})` : '';
}

/** Shared renderer for the HAZARDS and ADVISORY sections; they differ only in framing. */
function renderFindings(title, findings, paint, colour, options = {}) {
  const lines = [];
  const n = findings.length;
  lines.push(colour(paint.bold(`${title} (${n})`)));
  if (options.subtitle) lines.push(paint.dim(options.subtitle));
  lines.push('');

  findings.forEach((finding, index) => {
    lines.push(
      `${index + 1}. ${paint.bold(finding.component)} ${colour('EXDEV')} ` +
        paint.dim(`device ${finding.device}, project is on ${finding.projectDevice}`),
    );
    lines.push(`   ${finding.path}`);
    lines.push('');
    for (const line of wrap(finding.consequence, 76)) lines.push(`   ${line}`);
    lines.push('');
    lines.push(`   ${paint.cyan(options.label ?? 'Fix:')}`);
    for (const fix of finding.fixes) {
      for (const [i, line] of wrap(fix, 72).entries()) {
        lines.push(`     ${i === 0 ? '' : '  '}${line}`);
      }
    }
    if (index < n - 1) lines.push('');
  });

  if (options.footer) {
    lines.push('');
    lines.push(paint.dim(options.footer));
  }

  return lines;
}

function renderNotes(notes, paint) {
  const lines = [];
  lines.push(paint.yellow(paint.bold(`NOTES (${notes.length})`)));
  lines.push('');
  notes.forEach((note, index) => {
    lines.push(
      `${index + 1}. ${paint.bold(note.component)} ${paint.yellow(note.status)}` +
        (note.code ? paint.dim(` (${note.code})`) : ''),
    );
    lines.push(`   ${note.path}`);
    for (const line of wrap(note.consequence, 76)) lines.push(`   ${line}`);
    for (const fix of note.fixes) {
      for (const line of wrap(fix, 72)) lines.push(`     ${line}`);
    }
    if (index < notes.length - 1) lines.push('');
  });
  return lines;
}

/** Word wrap that never splits a token, so paths and commands stay copy-pasteable. */
export function wrap(text, width) {
  const out = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!line) {
        line = word;
      } else if (line.length + 1 + word.length <= width) {
        line += ' ' + word;
      } else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

export function renderJson(report) {
  return JSON.stringify(report, null, 2);
}
