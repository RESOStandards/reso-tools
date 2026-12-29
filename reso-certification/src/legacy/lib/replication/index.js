'use strict';

const { readFile, writeFile, mkdir } = require('fs/promises');
const { join, normalize, resolve } = require('path');
const { existsSync } = require('fs');

const { REPLICATION_STRATEGIES, fetchTopLevelResourceCount, describeSchemaErrors } = require('./utils');
const { NOT_OK, getLoggers } = require('../../common');

const { replicationIterator } = require('./replication-iterator');

const authService = require('./services/auth/oauth2');

const { generateJsonSchema, validate, VALIDATION_CONFIG_FILE } = require('../schema');

const {
  DEFAULT_DD_VERSION,
  handleError,
  scorePayload,
  writeAnalyticsReports,
  writeSchemaValidationErrorReport,
  writeSchemaValidationWarningsReport,
  getSystemRuntimeInfo,
  prepareRequests,
  buildOutputFilePath
} = require('./utils');

const { createReplicationStateServiceInstance } = require('../../common');

const DEFAULT_RATE_LIMITED_WAIT_MINUTES = 60,
  DEFAULT_SECONDS_DELAY_BETWEEN_REQUEST = 1;

/**
 * What `processPage` tells the driver after a page: keep pulling this entry's generator, or stop it.
 * The only reason to stop an entry today is the caller's record limit.
 */
const PAGE_VERDICTS = Object.freeze({
  CONTINUE: 'continue',
  STOP_ENTRY: 'stop-entry'
});

/**
 * Prepares a filter expression, accounting for OriginatingSystemName or ID
 * @param {String} filter filter expression to use
 * @param {Object} options object containing filter options
 * @returns adjusted filter with OriginatingSystemName or ID, when present
 */
const prepareFilterExpression = (filter, { originatingSystemId, originatingSystemName }) => {
  const filters = [];

  if (filter && filter?.length) {
    filters.push(filter);
  }

  if (originatingSystemName && originatingSystemName?.length) {
    filters.push(`OriginatingSystemName eq '${originatingSystemName}'`);
  } else if (originatingSystemId && originatingSystemId?.length) {
    filters.push(`OriginatingSystemID eq '${originatingSystemId}'`);
  }

  return filters && filters?.length ? filters.join(' and ') : null;
};

/**
 * @typedef {Object} ReplicationJob One strategy's pass over the resources. Everything not listed
 * here (credentials, output, limits, validation) is shared by every job of a run.
 * @property {string} strategy One of REPLICATION_STRATEGIES
 * @property {string} [filter] OData $filter for this job, before the OriginatingSystem clause is appended
 * @property {number} [top] OData $top for this job
 * @property {string} [orderby] OData $orderby for this job
 * @property {number} [maxPageSize] odata.maxpagesize for this job (NextLink)
 * @property {string} [label] Opaque to the engine; echoed on progress and on a rethrown error so a
 *   caller running several jobs can tell which one is reporting
 */

/** The job a single-strategy `replicate` call describes. */
const jobFromOptions = ({ strategy, filter, top, orderby, maxPageSize }) => ({ strategy, filter, top, orderby, maxPageSize });

/**
 * Phase 1 driver: open each entry's generator in order and pull it to completion before opening the
 * next. This is the loop the engine has always run; it is a function so the rotating driver can
 * replace it without touching how an entry is opened or how a page is processed.
 *
 * `break` out of `for await` calls the generator's `return()`, which is also what the old loop did.
 *
 * @param {Array<{job: ReplicationJob, request: Object}>} entries one per (job, request), in run order
 * @param {{openEntry: Function, processPage: Function}} hooks
 */
const driveToCompletion = async (entries, { openEntry, processPage }) => {
  for (const entry of entries) {
    const opened = await openEntry(entry);
    for await (const page of opened.generator) {
      if ((await processPage(opened, page)) === PAGE_VERDICTS.STOP_ENTRY) break;
    }
  }
};

/**
 * Replicates data for one or more jobs (strategies) over the same resources, credentials, state and
 * output. A job is what one `replicate` call used to be; the shared preparation (services, metadata
 * report, JSON schema) now happens once per run instead of once per strategy.
 *
 * Each job keeps the per-call behavior it had as a separate `replicate` call: its own request list,
 * its own schema-error accumulator, and its own report writes when it ends. A run of N jobs therefore
 * leaves the same files behind as N sequential calls did.
 *
 * @param {Object} args see `replicate`, plus `jobs`
 * @returns this function has no return value, but will produce side effects if outputPath is used (will write files)
 */
const replicateJobs = async ({
  jobs = [],
  serviceRootUri,
  bearerToken,
  clientCredentials = {},
  outputPath,
  limit,
  resourceName,
  expansions: expansionArrayOrCommaSeparatedString,
  metadataReportJson = {},
  pathToMetadataReportJson = '',
  rateLimitedWaitTimeMinutes = DEFAULT_RATE_LIMITED_WAIT_MINUTES,
  secondsDelayBetweenRequests = DEFAULT_SECONDS_DELAY_BETWEEN_REQUEST,
  shouldGenerateReports = true,
  jsonSchemaValidation = false,
  fromCli = false,
  version = DEFAULT_DD_VERSION,
  // Strict by default, matching this module's README and the legacy CLI's own -S default. Only this
  // function default had drifted to false, so a caller that omitted the option got the opposite of
  // what both of those documented.
  strictMode = true,
  originatingSystemName,
  originatingSystemId,
  REPLICATION_STATE_SERVICE = createReplicationStateServiceInstance(),
  shouldSaveResults = false,
  batchExpand = false,
  throwOnError = false,
  onProgress = () => {}
}) => {

  const { LOG, LOG_ERROR } = getLoggers(fromCli);

  try {
    if (!jobs.length) {
      throw new Error('At least one replication job is required!');
    }

    // error if unknown strategy is specified
    jobs.forEach(({ strategy }) => {
      if (!Object.values(REPLICATION_STRATEGIES).includes(strategy)) {
        throw new Error(`Unknown strategy: '${strategy}'!`);
      }
    });

    //initialize services, if needed
    REPLICATION_STATE_SERVICE.init();
    await authService.init({ bearerToken, clientCredentials });

    // expansions will be a comma-separated list if passed from the command line and array if called from a library
    const expansionsArray = Array.isArray(expansionArrayOrCommaSeparatedString)
      ? expansionArrayOrCommaSeparatedString
      : expansionArrayOrCommaSeparatedString?.split(',').map(x => x?.trim()) || [];

    // load metadata report if it's been passed in as a path
    const metadataReport =
      !pathToMetadataReportJson && !!metadataReportJson
        ? metadataReportJson
        : JSON.parse(await readFile(pathToMetadataReportJson, { encoding: 'utf8' }));

    // this needs to be done only once, and only if we're using schema validation
    // TODO: consider passing in when needed instead
    let generatedSchema, validationConfig;

    if (jsonSchemaValidation) {

      LOG('\nJSON Schema option passed. Generating schema...');

      generatedSchema = await generateJsonSchema({
        additionalProperties: false,
        metadataReportJson: metadataReport
      });

      validationConfig = JSON.parse(await readFile(VALIDATION_CONFIG_FILE)) || {};

      LOG('JSON Schema generation complete!');

    }

    REPLICATION_STATE_SERVICE.setMetadataMap(metadataReport);

    if (shouldSaveResults) {
      const resolvedPath = resolve(normalize(outputPath));
      if (!existsSync(resolvedPath)) {
        await mkdir(resolvedPath, { recursive: true });
      }
    }

    /**
     * One job, start to finish: its requests, its pages, its reports.
     * @param {ReplicationJob} job
     */
    const runJob = async job => {
      const { strategy, label: jobLabel } = job;

      //TODO: switch to logger
      LOG(`\nReplicating data from '${serviceRootUri}' with strategy '${strategy}'!`);

      const preparedFilter = prepareFilterExpression(job.filter, { originatingSystemId, originatingSystemName });

      // TODO: if scoring, need to group by similar resources/expansions
      // so we only hold one set of record hashes in memory at a time
      const requests = await prepareRequests({
        serviceRootUri,
        metadataReportJson: metadataReport,
        resourceName,
        expansions: expansionsArray,
        filter: preparedFilter,
        top: job.top,
        orderby: job.orderby,
        batchExpand
      });

      const startTime = new Date(),
        startTimeIsoTimestamp = startTime.toISOString();

      // The job's schema-error accumulator. Each job starts empty and writes its own report, which
      // is what each separate `replicate` call did. Whether a run should instead accumulate across
      // jobs is a reporting decision, not a refactoring one, so it is not made here.
      let schemaValidationResults = {};

      /**
       * Opens one (job, request) entry: fetches the top-level count the first time a resource is
       * seen, starts its generator, and creates the per-entry response statistics.
       */
      const openEntry = async ({ job: entryJob, request }) => {
        const { requestUri: initialRequestUri, resourceName } = request;

        // get top-level resource count if needed
        if (!REPLICATION_STATE_SERVICE.checkIfTopLevelResourceCountExists(resourceName)) {
          REPLICATION_STATE_SERVICE.setTopLevelResourceCount(
            resourceName,
            await fetchTopLevelResourceCount({
              resourceName,
              serviceRootUri,
              filter: preparedFilter,
              authService
            })
          );
        }

        return {
          job: entryJob,
          request,
          generator: replicationIterator({
            initialRequestUri,
            strategy: entryJob.strategy,
            limit,
            maxPageSize: entryJob.maxPageSize,
            secondsDelayBetweenRequests,
            authService
          }),
          // Welford's online algorithm — O(1) per update for running mean / variance.
          // Global aggregates feed the chart header. Anomaly detection is per-resource
          // (see byResourceStats below) since resources have very different
          // response-time distributions — a single global threshold misses slow
          // Property responses and false-flags fast Lookups. See #206.
          //
          // Per-resource Welford state + anomaly tracking. One-sided slow-only
          // threshold (`rt - mean > 2 * stddev`) so cache hits / 304s / empty
          // pages don't count.
          // Shape: { [resourceName]: { count, mean, M2, anomalyCount,
          //                            maxAnomalyMs, maxAnomalyDelta } }
          stats: {
            wCount: 0,
            wMean: 0,
            wM2: 0,
            wAnomalyCount: 0,
            byResourceStats: {},
            lastProgressTime: 0,
            replicationStartTime: Date.now()
          }
        };
      };

      const PROGRESS_INTERVAL_MS = 500;

      /**
       * Processes one page of one entry: statistics and progress, error handling, schema
       * validation, scoring, the optional page dump, and the record limit. Returns a PAGE_VERDICTS
       * value for the driver.
       */
      const processPage = async (
        { job: entryJob, request, stats },
        { hasResults = false, hasError = false, responseJson = {}, totalRecordsFetched = 0, requestUri, ...otherIteratorInfo }
      ) => {
        const { resourceName } = request;

        // Update running stats
        const responseTimeMs = otherIteratorInfo.responseTimeMs ?? 0;
        if (responseTimeMs > 0) {
          // Global running mean — drives the header "avg" display
          // and the backward-compat fields. No longer used for the
          // anomaly check.
          stats.wCount++;
          const delta = responseTimeMs - stats.wMean;
          stats.wMean += delta / stats.wCount;
          const delta2 = responseTimeMs - stats.wMean;
          stats.wM2 += delta * delta2;

          // Per-resource Welford + one-sided slow-only anomaly check.
          const rn = resourceName ?? 'unknown';
          if (!stats.byResourceStats[rn]) stats.byResourceStats[rn] = {
            count: 0, mean: 0, M2: 0,
            anomalyCount: 0, maxAnomalyMs: 0, maxAnomalyDelta: 0,
          };
          const s = stats.byResourceStats[rn];
          s.count++;
          const rDelta = responseTimeMs - s.mean;
          s.mean += rDelta / s.count;
          const rDelta2 = responseTimeMs - s.mean;
          s.M2 += rDelta * rDelta2;

          if (s.count >= 3) {
            const rStddev = Math.sqrt(s.M2 / s.count);
            if (responseTimeMs - s.mean > 2 * rStddev) {
              s.anomalyCount++;
              stats.wAnomalyCount++;
              if (responseTimeMs > s.maxAnomalyMs) {
                s.maxAnomalyMs = responseTimeMs;
                s.maxAnomalyDelta = responseTimeMs - s.mean;
              }
            }
          }
        }

        // Debounce progress updates
        const now = Date.now();
        if (now - stats.lastProgressTime >= PROGRESS_INTERVAL_MS) {
          stats.lastProgressTime = now;
          const topLevelCount = REPLICATION_STATE_SERVICE.checkIfTopLevelResourceCountExists(resourceName)
            ? Number(REPLICATION_STATE_SERVICE.getTopLevelResourceCounts()[resourceName])
            : null;
          const hasCount = topLevelCount != null && !isNaN(topLevelCount);
          const hasLimit = limit != null && !isNaN(Number(limit));
          const target = hasCount && hasLimit
            ? Math.min(topLevelCount, Number(limit))
            : hasLimit ? Number(limit) : hasCount ? topLevelCount : null;
          const elapsedSec = (now - stats.replicationStartTime) / 1000;
          const throughput = elapsedSec > 0 ? totalRecordsFetched / elapsedSec : 0;

          // Aggregate stats across all strategies from the state service
          const allResponses = REPLICATION_STATE_SERVICE.getResponses();
          const globalRecordsFetched = allResponses.reduce((sum, r) => sum + (r.recordCount ?? 0), 0);
          const globalBytes = allResponses.reduce((sum, r) => sum + (r.responseBytes ?? 0), 0);

          // Per-resource breakdown
          const byResource = {};
          for (const r of allResponses) {
            const rn = r.resourceName ?? 'unknown';
            if (!byResource[rn]) byResource[rn] = { resourceName: rn, recordCount: 0, bytes: 0 };
            byResource[rn].recordCount += r.recordCount ?? 0;
            byResource[rn].bytes += r.responseBytes ?? 0;
          }
          // Merge per-resource Welford state for any resource that's
          // been seen in the response stream. Resources without timed
          // responses stay without these fields (UI handles absence).
          for (const rn of Object.keys(byResource)) {
            const s = stats.byResourceStats[rn];
            if (s && s.count > 0) {
              byResource[rn].meanMs = Math.round(s.mean);
              byResource[rn].anomalyCount = s.anomalyCount;
              if (s.anomalyCount > 0) {
                byResource[rn].maxAnomalyMs = Math.round(s.maxAnomalyMs);
                byResource[rn].maxAnomalyDelta = Math.round(s.maxAnomalyDelta);
              }
            }
          }
          const resourceStats = Object.values(byResource);

          onProgress({
            resourceName,
            totalRecordsFetched: globalRecordsFetched,
            totalBytes: globalBytes,
            resourceStats,
            pagesFetched: otherIteratorInfo.pagesFetched ?? 0,
            strategy: entryJob.strategy,
            jobLabel: entryJob.label,
            target,
            meanResponseMs: Math.round(stats.wMean),
            throughput: Math.round(throughput),
            anomalyCount: stats.wAnomalyCount,
            totalRequests: stats.wCount,
          });
        }

        //handle errors
        if (hasError) {
          const { error } = otherIteratorInfo;
          // some errors, like HTTP 429, might be able to be handled
          await handleError({ error, rateLimitedWaitTimeMinutes });
        } else if (hasResults) {
          if (jsonSchemaValidation) {
            schemaValidationResults =
              validate({
                version,
                jsonPayload: responseJson,
                errorMap: schemaValidationResults,
                jsonSchema: generatedSchema,
                resourceName,
                validationConfig,
                // replicated over the provider's Web API → transport rules (#298): maxLength is a MUST
                // whether or not the page carries @reso.context; the context is validated when present.
                acquisition: 'transport'
              }) ?? {};

            // One line per page that has errors, carrying the totals and the per-class breakdown. A page
            // with errors that printed nothing would read as a page that passed.
            const schemaReport = describeSchemaErrors({ errorMap: schemaValidationResults, resourceName });
            if (schemaReport.line) LOG_ERROR(schemaReport.line);

            const hasValidationErrors = schemaReport.totals !== null;

            if (hasValidationErrors) {
              if (strictMode) {
                await writeSchemaValidationErrorReport({ outputPath, errorMap: schemaValidationResults });
                if (throwOnError) {
                  // The totals travel in the message as well as the attached results: a caller that only
                  // surfaces `err.message` otherwise reports a failure with no magnitude.
                  const err = new Error(`Schema validation errors found in the ${resourceName} payload: ${schemaReport.totals}`);
                  err.schemaValidationResults = schemaValidationResults;
                  throw err;
                }
                LOG_ERROR('Exiting!');
                process.exit(NOT_OK);
              }
            }
          }

          if (shouldGenerateReports) {
            // The strategy is deliberately not added to what scorePayload records: today's reports do
            // not carry it, and this refactor changes no output.
            scorePayload({
              ...request,
              ...otherIteratorInfo,
              requestUri,
              jsonData: responseJson,
              hasError,
              replicationStateServiceInstance: REPLICATION_STATE_SERVICE
            });
          }

          if (shouldSaveResults) {
            REPLICATION_STATE_SERVICE.incrementResourcePageCount(resourceName);

            const resultsPath = buildOutputFilePath({ outputPath, isoTimestamp: startTimeIsoTimestamp, resourceName });
            await mkdir(resultsPath, { recursive: true });
            await writeFile(
              resolve(normalize(join(resultsPath, `page-${REPLICATION_STATE_SERVICE.getResourcePageCount(resourceName)}.json`))),
              JSON.stringify(responseJson)
            );
          }
        }

        if (!!limit && totalRecordsFetched >= limit) {
          LOG(`Reached specified record limit of ${limit}\n`);
          return PAGE_VERDICTS.STOP_ENTRY;
        }

        return PAGE_VERDICTS.CONTINUE;
      };

      try {
        // Each resource and expansion will have its separate set of requests
        await driveToCompletion(
          requests.map(request => ({ job, request })),
          { openEntry, processPage }
        );
      } catch (err) {
        // With throwOnError, propagate a mid-run error (a strictMode schema-validation throw, or a
        // parse/scoring failure) to the top-level catch so the caller's exit code reflects it — instead of
        // the bare `return` that silently ended the run and resolved as success (which defeated --strict).
        // Log only when swallowing (throwOnError false); on a rethrow the top-level catch logs it once.
        if (throwOnError) {
          // Name the job on the way out, so a caller running several can say which one stopped the run.
          if (err && typeof err === 'object' && !err.replicationJob) {
            err.replicationJob = { strategy, label: jobLabel };
          }
          throw err;
        }
        LOG_ERROR(err);
        // Ends this job without its reports, as the bare return ended the whole call before.
        return;
      }

      if (shouldGenerateReports) {
        try {
          // Each report is written on its own terms rather than as an either/or. These were once
          // exclusive, which meant any run that found errors produced the error file and NOTHING
          // else — no warnings file, no availability analytics. That is backwards for the mode the
          // errors belong to: a relaxed run exists precisely to survey a feed, so the run that has
          // the most to report was the one that reported the least.
          if (jsonSchemaValidation && schemaValidationResults?.stats?.totalErrors > 0) {
            await writeSchemaValidationErrorReport({ outputPath, errorMap: schemaValidationResults });
          }
          // #298 — the transport-path context findings are warnings until DD 3.0 and were otherwise invisible.
          if (jsonSchemaValidation && schemaValidationResults?.stats?.totalWarnings > 0) {
            await writeSchemaValidationWarningsReport({ outputPath, errorMap: schemaValidationResults });
          }
          await writeAnalyticsReports({
            outputPath,
            version,
            serviceRootUri,
            replicationStateService: REPLICATION_STATE_SERVICE
          });
        } catch (err) {
          LOG_ERROR(`Could not write report! ${err}`);
          if (throwOnError) throw err;
          process.exit(NOT_OK);
        }
      }

      if (fromCli) {
        getSystemRuntimeInfo({
          version,
          startTime,
          resourceAvailabilityMap: REPLICATION_STATE_SERVICE.getResourceAvailabilityMap()
        });
      }
    };

    for (const job of jobs) {
      await runJob(job);
    }
  } catch (err) {
    // Log only when swallowing. That is the rule the inner catches state and defer to this one for,
    // and this one did not follow it: it inspected the error object and then rethrew, so a caller that
    // reports the failure properly got it reported twice -- once as its own summary line, and once as
    // a stack trace with the entire validation result dumped beneath it. For a strict-mode schema
    // failure, which is an expected outcome of a certification run rather than a fault, that reads as
    // a crash. Every caller of the rethrow reports it: the Data Dictionary pipeline as a failed step,
    // the replicate command as a one-line message.
    if (throwOnError) throw err;
    LOG_ERROR(err);
    process.exit(NOT_OK);
  }
};

/**
 * Replicates data from the given OData request URL using the given strategy, credentials, and options
 *
 * One strategy per call. A run that needs several strategies over the same state calls
 * `replicateJobs` once instead of this several times.
 *
 * @param {Object} args this function takes multiple parameters
 * @returns this function has no return value, but will produce side effects if outputPath is used (will write files)
 */
const replicate = async options => replicateJobs({ ...options, jobs: [jobFromOptions(options)] });

module.exports = {
  PAGE_VERDICTS,
  replicate,
  replicateJobs
};
