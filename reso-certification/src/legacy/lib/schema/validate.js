'use strict';

const Ajv = require('ajv');
const addFormats = require('ajv-formats');
// chalk removed — ESM-only v5 doesn't work with require()
const ajvErrors = require('ajv-errors');
const { DEFAULT_DD_VERSION } = require('../../common');
const {
  parseNestedPropertyForResourceAndField,
  addCustomValidationForEnum,
  addPayloadError,
  determineType,
  normalizeAtField,
  getValidDataDictionaryVersions,
  isValidDataDictionaryVersion,
  combineErrors,
  updateCacheAndStats,
  getResourceAndVersion,
  getMaxLengthMessage,
  VALIDATION_ERROR_MESSAGES,
  SCHEMA_ERROR_KEYWORDS,
  getKeyFieldForResource,
  getValueForKeyField,
  chunkPayload
} = require('./utils');
const { validationContext } = require('./context');
const { checkResoContext } = require('./reso-context');

/**
 * @typedef {import('ajv').ValidateFunction} ValidateFunction
 */

const ajv = new Ajv({ allErrors: true, coerceTypes: false, strict: true });

// support types like date
addFormats(ajv);
// better structure for errors
ajvErrors(ajv);

// add custom handling for enums
addCustomValidationForEnum(ajv);

// cache of schemas
const schemaCache = new Map();
const ORIGINAL_SCHEMA = 'original_schema';

/**
 *
 * @param {Object} obj
 * @param {string} obj.resourceName
 * @param {string} obj.fileName
 * @param {string} obj.version
 * @param {{}} obj.jsonSchema
 * @param {{}} obj.jsonPayload
 * @param {{}} obj.errorMap
 * @param {Boolean?} obj.isResoDataDictionarySchema
 * @param {Object} obj.validationConfig
 * @param {boolean} obj.disableKeys
 * @param {boolean} obj.chunk
 * @param {'transport'|'rcf'=} obj.acquisition  how the payload was obtained (#298): 'transport' = a Web API Core page,
 *   a DD run replicated over the provider's Web API, an $expand child → DD/Core rules (maxLength is a MUST), the
 *   context optional until DD 3.0 and validated when present (warnings until 3.0); 'rcf' = a RESO Common Format
 *   payload, taken as-is → local fields and values outside the standard set accepted, a DD field held to its
 *   type, length / precision / scale beyond the DD's advisory, the context REQUIRED and validated (errors).
 *   Omitted → the legacy presence heuristic (mode = !!payload['@reso.context']) for callers that have not
 *   declared a path: advisory length when a context is present, nothing else relaxed.
 *   On 'transport' the REQUESTED resource and the run's version select the schema; a present context is a
 *   consistency signal, never the switch. On 'rcf' the context is the payload's model identifier and selects.
 * @param {boolean=} obj.embedded  the payload is an item embedded in a page (an $expand child): its context, when
 *   present, is checked, but an absent one is never a finding (the page carries it).
 * @param {boolean=} obj.contextChecked  the payload is a later batch of records from one already validated: its
 *   context and its resource were checked with the first batch, so neither is checked, counted or reported again.
 *
 * @returns Intermediate error and warning caches along with stats. Can be combined later using `combineErrors`
 */
const validate = ({
  jsonSchema: schema = {},
  resourceName = 'Property',
  jsonPayload: payload,
  errorMap = {},
  fileName = '',
  version,
  isResoDataDictionarySchema = false /*CLI only */,
  validationConfig = {},
  disableKeys,
  chunk = false,
  acquisition,
  embedded = false,
  contextChecked = false
} = {}) => {
  const { stats = { totalErrors: 0, totalWarnings: 0 }, errorCache = {}, warningsCache = {}, payloadErrors = {} } = errorMap;

  const oldOneOf = structuredClone(schema.oneOf);
  let schemaId;

  // Every exit below hands back the merged caches, so a finding recorded on a fresh accumulator (a context
  // finding, a payload error) reaches the caller, and a caller that destructures `stats` never sees an empty map.
  const result = extra => ({ ...errorMap, stats, errorCache, warningsCache, payloadErrors, ...extra });

  validationContext.setValidationConfig(validationConfig);
  validationContext.setSchema(schema);
  validationContext.setPayloadType(payload.value ? 'MULTI' : 'SINGLE');
  validationContext.setKeysDisabled(disableKeys);

  // Transport: the requested resource is authoritative for schema selection and the run's version for the
  // version; the context, when present, only supplies a version the caller did not (a consistency signal, never
  // the switch). RCF and the legacy presence heuristic: the context is the model identifier and selects.
  const contextData =
    acquisition === 'transport'
      ? { resource: resourceName, version: version || getResourceAndVersion({ payload, resource: resourceName, version }).version }
      : getResourceAndVersion({
          payload,
          resource: resourceName,
          version
        });

  const formattedResourceName = Object.keys(schema?.definitions ?? {}).find(r => r.toLowerCase() === contextData?.resource?.toLowerCase());

  validationContext.setActiveResource(formattedResourceName || contextData?.resource);
  validationContext.setVersion(version || contextData.version);
  // Severity follows the acquisition path, not the annotation's presence (#298). Legacy callers that pass no
  // path keep the presence heuristic.
  const isRCF = acquisition === 'rcf' ? true : acquisition === 'transport' ? false : !!payload['@reso.context'];
  validationContext.setRCF(isRCF);
  validationContext.setAcquisition(acquisition);

  const ddVersion = validationContext.getVersion();

  // Validate the context itself when a path is declared: shape (RCF "Context" / the IANA `reso` URN registration
  // §3.4.1(a), lowercase resource name,
  // additional trailing parameters allowed), version against the run's declared version, resource against the
  // requested resource. RCF → errors; transport → warnings until DD 3.0, then errors and required.
  let contextErrorsCounted = 0;
  if ((acquisition === 'rcf' || acquisition === 'transport') && !contextChecked) {
    const { findings } = checkResoContext({ context: payload['@reso.context'], resource: resourceName, version, mode: acquisition, embedded });
    contextErrorsCounted = findings.filter(({ severity }) => severity === 'error').length;
    findings.forEach(({ severity, message }) =>
      updateCacheAndStats({
        cache: severity === 'warning' ? warningsCache : errorCache,
        resourceName: resourceName ?? '_INVALID_',
        failedItemName: '@reso.context',
        message,
        fileName,
        stats,
        isWarning: severity === 'warning'
      })
    );
  }

  try {
    /**
     * Step 1 - Analyze the payload and parse out the relevant data like the version, resourceName, etc.
     *
     * Using this additional info we can improve our generated schema by providing a resource against which
     * the payload should be validated.
     */
    let validPayload = true;
    if (!payload['@reso.context']) {
      if (!ddVersion) {
        validPayload = false;
        throw new Error('Version is required for payloads without "@reso.context" property');
      }
    }

    try {
      const { definitions } = schema;
      const singleValueSchema = schema?.oneOf?.find(s => !s.properties.value);
      const multiValueSchema = schema?.oneOf?.find(s => s.properties.value);

      // A later batch of a payload whose resource could not be resolved: the first batch recorded that once.
      if (!formattedResourceName && contextChecked) return result();
      if (!formattedResourceName) {
        // The payload cannot be validated: its context could not be resolved to a resource, or it names one
        // the schema does not define. That is never a pass: the payload error is kept for callers that read it,
        // and ONE counted error carries the fact into every report and exit code (review of 2026-09-19: the
        // crash this exit used to produce had become a silent "0 errors" once every exit returned its caches).
        // When the context check above already counted an error for this payload (rcf / transport paths), that
        // error is the record; a second one would double-count the same file.
        const unresolved = !contextData?.resource;
        const unknownResource = contextData?.resource || resourceName || '_INVALID_';
        console.log(`Found invalid resource: ${unknownResource}`);
        addPayloadError(unknownResource, fileName, 'Invalid resource', payloadErrors);
        if (contextErrorsCounted === 0) {
          updateCacheAndStats({
            cache: errorCache,
            resourceName: unknownResource,
            failedItemName: '@resource',
            message: unresolved
              ? `The "@reso.context" value could not be resolved to a resource; the payload was not validated (found ${JSON.stringify(payload['@reso.context'])})`
              : `The resource "${unknownResource}" is not defined in the schema for Data Dictionary ${ddVersion}; the payload was not validated`,
            fileName,
            stats,
            isWarning: false
          });
        }
        return result();
      }
      resourceName = formattedResourceName;
      if (!payload.value) {
        schema.oneOf = [singleValueSchema];
        schemaId = `single-${formattedResourceName}`;
        // extend the generated schema with new info from the specific payload
        Object.assign(singleValueSchema.properties, definitions[formattedResourceName].properties);
      } else {
        schema.oneOf = [multiValueSchema];
        multiValueSchema.properties.value.items = {
          $ref: `#/definitions/${formattedResourceName}`
        };
        schemaId = `multi-${formattedResourceName}`;
      }
    } catch (error) {
      validPayload = false;
      console.error('ERROR: ' + error.message);
      addPayloadError(resourceName, fileName, error.message, payloadErrors);
    }

    if (!validPayload) return result();

    // Step 2 - Validate with AJV and generate error report
    const [selectedSchema] = schema.oneOf;
    const additionalPropertiesAllowed = selectedSchema.properties.value
      ? schema.definitions[Object.keys(schema.definitions)[0]].additionalProperties
      : selectedSchema.additionalProperties;

    const originalSchema = schemaCache.get(ORIGINAL_SCHEMA);
    if (originalSchema !== schema) {
      schemaCache.clear();
      schemaCache.set(ORIGINAL_SCHEMA, schema);
    }

    let cachedSchema = schemaCache.get(schemaId);
    if (!cachedSchema) {
      cachedSchema = { ...schema };
      schemaCache.set(schemaId, cachedSchema);
    }

    const validate = ajv.compile(cachedSchema);

    let chunkedPayload = [payload];
    if (chunk) {
      chunkedPayload = chunkPayload(payload);
    }
  
    for (const p of chunkedPayload) {
      const valid = validate(p);
      if (!valid) {
        generateErrorReport({
          validate,
          json: p,
          additionalPropertiesAllowed,
          resourceName,
          errorCache,
          warningsCache,
          stats,
          fileName,
          isResoDataDictionarySchema,
          version: ddVersion,
          isRCF: validationContext.isRCF(),
          metadataMap: schema?.definitions?.MetadataMap || {}
        });
      }
    }
    return result({ version: ddVersion });
  } finally {
    // The schema's oneOf is mutated per resource above and ajv compiles lazily: a throw on any path (a compile
    // failure for one resource's schema, a payload error) must leave no residue for the next resource, and the
    // module-level validation context must not leak into the next call.
    schema.oneOf = oldOneOf;
    validationContext.reset();
  }
};

/**
 * TODO
 * @param {Object} obj
 * @param {Record<string, {}>} obj.payloads
 * @param {{}} obj.schema
 * @param {string} obj.resourceNameFromArgs
 * @param {string} obj.versionFromArgs
 * @param {Object} obj.validationConfig
 * @param {boolean} obj.disableKeys
 *
 * @returns The processed error report
 */
const validatePayload = ({ payloads = {}, schema, resourceNameFromArgs = '', versionFromArgs, validationConfig = {}, disableKeys }) => {
  const payloadErrors = {};
  const errorCache = {};
  const warningsCache = {};
  const stats = {
    totalErrors: 0,
    totalWarnings: 0
  };

  let errorMap = {
    payloadErrors,
    errorCache,
    warningsCache,
    stats
  };

  const isResoDataDictionarySchema = schema instanceof Map;

  Object.entries(payloads).forEach(([fileName, payload]) => {
    const { version } = getResourceAndVersion({ payload, version: DEFAULT_DD_VERSION });
    errorMap = validate({
      version: versionFromArgs,
      jsonPayload: payload,
      fileName,
      errorMap,
      jsonSchema: isResoDataDictionarySchema ? schema.get(version) : schema,
      resourceName: resourceNameFromArgs,
      isResoDataDictionarySchema,
      validationConfig,
      disableKeys
    });
  });

  const errorReport = combineErrors(errorMap);

  if (stats?.totalErrors || stats?.totalWarnings) {
    return {
      errors: errorReport
    };
  }
};
/**
 * @param {Object} obj
 * @param {boolean} obj.isRCF
 * @param {string} obj.resourceName
 * @param {string} obj.fileName
 * @param {string} obj.version
 * @param {Boolean} obj.isResoDataDictionarySchema
 * @param {{}} obj.errorCache
 * @param {{}} obj.warningsCache
 * @param {ValidateFunction} obj.validate
 * @param {{totalWarnings: Number, totalErrors: Number}} obj.stats
 *
 * Processes the raw validation results from AJV.
 */
/**
 * The Data Dictionary type of the field an ajv instancePath points at, walking every expansion level: each
 * non-numeric segment (other than `value`) is looked up on the CURRENT model; an expansion entry advances the
 * model to its target type; the last field entry's `type` is the answer. `parseNestedPropertyForResourceAndField`
 * resolves one expansion level (its sourceModel / sourceModelField), which is enough for the report's naming but
 * not for a type lookup two expansions deep (Property → ListAgent → Office.NumberOfBranches).
 *
 * @returns {string|undefined} the DD type, or undefined for a local field or an unresolvable path
 */
const resolveDdTypeAlongPath = (metadataMap, resourceName, segments) => {
  let model = resourceName;
  let type;
  for (const segment of segments ?? []) {
    if (segment === 'value' || !Number.isNaN(Number(segment))) continue;
    const entry = metadataMap?.[model]?.[segment];
    if (!entry) return undefined;
    if (entry.isExpansion) {
      model = entry.typeName || model;
      type = undefined;
    } else {
      type = entry.type;
    }
  }
  return type;
};

const generateErrorReport = ({
  validate,
  json,
  resourceName,
  errorCache,
  warningsCache,
  stats,
  fileName,
  version,
  isResoDataDictionarySchema,
  isRCF,
  metadataMap
}) => {
  validate.errors.reduce((acc, { instancePath, message, keyword, params, failedItemValue: value, isWarning, transformedValue, failedEnum }) => {
    if (!instancePath && keyword !== SCHEMA_ERROR_KEYWORDS.ADDITIONAL_PROPERTIES) return acc;
    const nestedPayloadProperties = instancePath?.split('/')?.slice(1) || [];
    let failedItemValue = '';

    const schema = validationContext.getSchema();

    if (value !== undefined && value !== null) {
      failedItemValue = value;
    } else {
      // grab the nested value of the failed item from the payload
      failedItemValue = nestedPayloadProperties.reduce((val, curr) => {
        if (!val && json[curr] !== undefined) return json[curr];
        return val?.[curr] !== undefined ? val?.[curr] : val;
      }, null);
    }

    // The offending value is kept on its own channel before `failedItemValue` is blanked, so the report can
    // name WHICH value failed and not only how many did. See updateCacheAndStats.
    let failedTypeValue;
    if (keyword === SCHEMA_ERROR_KEYWORDS.TYPE) {
      const schemaType = params?.type;
      const schemaTypeFormatted = Array.isArray(schemaType) ? schemaType.join(' or ') : schemaType;
      message = `MUST be ${schemaTypeFormatted} but found ${determineType(failedItemValue)}`;
      transformedValue = determineType(failedItemValue);
      failedTypeValue = failedItemValue;
      failedItemValue = '';
    }


    const { fieldName, sourceModel, sourceModelField: modelField, index, expansionIndex } = parseNestedPropertyForResourceAndField({
      arr: nestedPayloadProperties,
      metadataMap: schema?.definitions?.MetadataMap,
      parentResourceName: resourceName
    });
    let sourceModelField = modelField;

    // The generator types a scale-0 Edm.Decimal as JSON `integer`, so a fractional value fails the `type`
    // keyword. That is the Data Dictionary SCALE exceeded, not a wrong type: on the declared RCF path (as-is: type
    // is a MUST, length, scale and precision beyond the DD's are warnings) it is reported as a scale warning; a
    // non-numeric value stays the type MUST, and transport keeps the MUST.
    const failedDdType = resolveDdTypeAlongPath(metadataMap, resourceName, nestedPayloadProperties);
    if (
      keyword === SCHEMA_ERROR_KEYWORDS.TYPE &&
      transformedValue === 'decimal' &&
      (Array.isArray(params?.type) ? params.type.includes('integer') : params?.type === 'integer') &&
      failedDdType === 'Edm.Decimal' &&
      validationContext.getAcquisition() === 'rcf'
    ) {
      isWarning = true;
      message = 'SHOULD have no decimal places (Data Dictionary scale 0)';
    }

    if (
      keyword === SCHEMA_ERROR_KEYWORDS.TYPE &&
      params?.type === SCHEMA_ERROR_KEYWORDS.OBJECT &&
      metadataMap?.[resourceName]?.[fieldName]?.nullable &&
      transformedValue === SCHEMA_ERROR_KEYWORDS.NULL
    ) {
      return acc;
    }

    let failedItemName = fieldName;
    if (params?.additionalProperty) {
      if (sourceModel) {
        sourceModelField = params?.additionalProperty;
      } else {
        failedItemName = params?.additionalProperty;
      }
    }

    if (keyword === SCHEMA_ERROR_KEYWORDS.ADDITIONAL_PROPERTIES) {
      if (!failedItemName) failedItemName = params?.additionalProperty;
      failedItemValue = '';
      message = isResoDataDictionarySchema
        ? `Additional fields found that are not part of Data Dictionary ${version}`
        : 'Fields MUST be advertised in the metadata';
    }

    if (['@odata', '@reso'].some(c => failedItemName?.startsWith(c))) {
      // we don't want to error out on these fields
      return acc;
    }

    // ignore fields with '@' in the middle or start of the string
    const normalizedField = normalizeAtField(failedItemName);
    const normalizedExpansionField = sourceModelField ? normalizeAtField(sourceModelField) : null;
    if (normalizedField !== failedItemName || (sourceModelField && sourceModelField !== normalizedExpansionField)) {
      return acc;
    }

    let resolvedKeyword = keyword;
    if (keyword === SCHEMA_ERROR_KEYWORDS.ERROR_MESSAGE) {
      resolvedKeyword = params?.errors?.[0]?.keyword || keyword;
    }

    if (failedItemValue?.['constructor'] === Object && resolvedKeyword === SCHEMA_ERROR_KEYWORDS.ADDITIONAL_PROPERTIES) {
      failedItemValue = SCHEMA_ERROR_KEYWORDS.ADDITIONAL_PROPERTIES;
    }

    if (resolvedKeyword === SCHEMA_ERROR_KEYWORDS.MAX_LENGTH) {
      failedItemValue = '';
      if (isRCF) {
        isWarning = true;
      } else {
        message = getMaxLengthMessage(
          params?.errors?.find(e => e?.params?.limit),
          isRCF
        );
      }
    }

    // A numeric value over the Data Dictionary precision (the schema's `maximum` on a scale-0 decimal) is, like
    // length, advisory on the DECLARED RCF path: RCF is taken as-is, and a DD field is held to its TYPE (a MUST)
    // while length, scale and precision beyond the DD's are reported as warnings. Declared, not the presence
    // heuristic: legacy callers validating provider metadata against a payload that happens to carry a context
    // keep the DD rules.
    // Only the precision cap the generator puts on a scale-0 Edm.Decimal; the Edm.Int16/32/64 range caps are the
    // type's own bounds and stay a MUST on every path.
    if (resolvedKeyword === SCHEMA_ERROR_KEYWORDS.MAXIMUM && validationContext.getAcquisition() === 'rcf' && failedDdType === 'Edm.Decimal') {
      isWarning = true;
      message = `SHOULD not exceed the Data Dictionary precision (maximum ${params?.limit ?? params?.errors?.[0]?.params?.limit ?? ''})`;
    }

    const keysDisabled = validationContext.keysDisabled();
    const multiPayload = validationContext.getPayloadType() === 'MULTI';
    const payload = multiPayload ? json : { value: [json] };
    const keyField = isWarning || keysDisabled ? null : getKeyFieldForResource(sourceModel ?? resourceName);

    const keyFieldValue = isWarning || keysDisabled
      ? null
      : getValueForKeyField({
        keyField,
        payload,
        index: multiPayload ? index : 0,
        expansionIndex: multiPayload ? expansionIndex : index,
        expansionField: failedItemName,
        isExpansion: !!sourceModel
      });

    // An expanded record's key is reported with the key of the record it was expanded from (the parent key rule,
    // see schema/utils): that record is the requested resource's, at the same place in the payload. Read only; the
    // payload is not changed, and what is validated is not either.
    const parentKeyField = sourceModel && keyField ? getKeyFieldForResource(resourceName) : null;
    const parentKeyFieldValue = parentKeyField
      ? getValueForKeyField({ keyField: parentKeyField, payload, index: multiPayload ? index : 0, isExpansion: false })
      : null;

    updateCacheAndStats({
      cache: isWarning ? warningsCache : errorCache,
      resourceName: resourceName,
      failedItemName,
      message,
      fileName,
      stats,
      failedItemValue,
      isWarning,
      sourceModel,
      sourceModelField,
      keyField,
      keyFieldValue,
      parentKeyField,
      parentKeyFieldValue,
      failedEnum,
      failedTypeValue
    });
    return acc;
  }, {});
};

module.exports = {
  validatePayload,
  isValidDataDictionaryVersion,
  validate,
  combineErrors,
  VALIDATION_ERROR_MESSAGES
};
