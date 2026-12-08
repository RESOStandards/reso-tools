/**
 * How a command says what a variations report warns about.
 *
 * A warning is never a variation and never changes a result (see `VariationWarning`), so a command prints
 * these lines beside its summary and leaves its exit code alone.
 */

import type { VariationsServiceReport } from './service.js';

/**
 * The lines to print for a report's warnings, each under the command's own prefix: a count, then one line per
 * warning. No lines when the report has no warnings, which is every report from a service that lists none.
 */
export const variationWarningLines = (report: Pick<VariationsServiceReport, 'warnings'>, prefix: string): ReadonlyArray<string> => {
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  return warnings.length === 0
    ? []
    : [
        `${prefix}: ${warnings.length} warning${warnings.length === 1 ? '' : 's'}. Warnings do not change the result`,
        ...warnings.map(warning => `${prefix}:   ${warning.message}`)
      ];
};
