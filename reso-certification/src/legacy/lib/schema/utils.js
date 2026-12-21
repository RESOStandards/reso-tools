'use strict';

const fs = require('fs/promises');
const fsPromises = fs;
const path = require('path');
const { readZipFileContents, DATA_DICTIONARY_VERSIONS, parseResoUrn } = require('../../common');
const { validationContext } = require('./context');

const IGNORE_ENUMS = 'ignoreEnumerations';

const isReservedKey = key => {
  const reservedKeys = ['__proto__', 'constructor', 'prototype'];
  return reservedKeys.includes(key);
};

/**
 * @param {Object} obj
 * @param {string} obj.inputPath
 * @param {{}} obj.fileContentsMap
 *
 * @description Takes an input path as a JSON file, directory, or zip file. Flattens all nested JSON files into the output directory.
 */
const processFiles = async ({ inputPath, fileContentsMap }) => {
  const stats = await fsPromises.stat(inputPath);

  if (stats.isFile()) {
    const fileName = path.basename(inputPath);
    const contents = await processFile({ filePath: inputPath });
    if (fileName.endsWith('.zip')) {
      const parsedContents = {};
      Object.keys(contents).forEach(file => {
        parsedContents[file] = JSON.parse(contents[file]);
      });
      Object.assign(fileContentsMap, parsedContents);
    } else {
      fileContentsMap[inputPath] = contents;
    }
  } else if (stats.isDirectory()) {
    const files = await fsPromises.readdir(inputPath);
    for (const file of files) {
      const fileName = path.basename(file);
      if (fileName === '.DS_Store') continue;
      const filePath = path.join(inputPath, file);
      const content = await processFile({
        filePath
      });
      if (fileName.endsWith('.zip')) {
        const parsedContents = {};
        Object.keys(content).forEach(file => {
          parsedContents[file] = JSON.parse(content[file]);
        });
        Object.assign(fileContentsMap, parsedContents);
      } else {
        fileContentsMap[filePath] = content;
      }
    }
  } else {
    console.error(`Unsupported file type: ${inputPath}`);
  }
};

/**
 * @param {Object} obj
 * @param {string} obj.filePath
 *
 * @description Process JSON and zip files and copy them to the output path
 */
const processFile = async ({ filePath }) => {
  const ext = path.extname(filePath);

  if (ext === '.json') {
    return JSON.parse((await readFile(filePath)).toString());
  } else if (ext === '.zip') {
    return readZipFileContents(filePath);
  } else {
    console.error(`Unsupported file type: ${filePath}`);
  }
};

/**
 *
 * TODO: this already exists elsewhere - move to common
 *
 * @param {string} filePath
 * @returns Contents read from the file. Returns null if file isn't present.
 */
const readFile = async filePath => {
  try {
    return await fs.readFile(filePath);
  } catch (err) {
    console.error(`Could not read file from path '${filePath}'! Error: ${err}`);
    return null;
  }
};

/**
 * @param {string} dirName
 *
 * @description Checks if a directory exists. If not it creates the directory. If there was an error creating the directory, it returns null otherwise a truthy value.
 */
const createDirectoryIfNotPresent = async dirName => {
  try {
    await fs.stat(dirName);
  } catch {
    try {
      await fs.mkdir(dirName);
    } catch {
      return null;
    }
  }
  return true;
};

/**
 * @param {string} path
 * @param {string} data
 *
 * @description Attempts to write data intp a given file path. Returns tru on success and false in case of a failure.
 */
const writeFile = async (path, data) => {
  await fs.writeFile(path, data);
  return true;
};

/**
 * Here we try to parse out the field/resource/expansion for which the validation failed.
 *
 * Some examples of what ajv's error path `arr` might look like:
 * - ["value","0","AboveGradeFinishedAreaSource"]
 * - ["AboveGradeFinishedAreaSource"]
 * - ["Media","0","MediaCategory"]
 * - []
 * - ["value","0","ListAgent","MemberAlternateId"]
 *
 * @param {Object} obj
 * @param {string[]} obj.arr
 * @param {Object} obj.metadataMap
 * @param {string} obj.parentResourceName
 * @returns {{parentResourceName: string, sourceModel: string?, sourceModelField: string?, fieldName: string?, index: number?, expansionIndex: number?}}
 */
const parseNestedPropertyForResourceAndField = ({ arr, metadataMap, parentResourceName }) => {
  return arr.reduce(
    (acc, field) => {
      if (isNaN(Number(field)) && field !== 'value') {
        if (field === parentResourceName) {
          return {
            ...acc,
            parentResourceName: field
          };
        } else if (metadataMap?.[parentResourceName]?.[field]?.isExpansion) {
          return {
            ...acc,
            sourceModel: metadataMap?.[parentResourceName]?.[field]?.typeName,
            fieldName: field
          };
        } else {
          if (acc?.sourceModel) {
            return {
              ...acc,
              sourceModelField: field
            };
          }
          return {
            ...acc,
            fieldName: field
          };
        }
      } else if (!isNaN(Number(field))) {
        if (acc.index === null) {
          return {
            ...acc,
            index: Number(field)
          };
        } else if (acc.expansionIndex === null) {
          return {
            ...acc,
            expansionIndex: Number(field)
          };
        }
        return acc;
      } else {
        return acc;
      }
    },
    { parentResourceName, sourceModel: null, sourceModelField: null, fieldName: null, index: null, expansionIndex: null }
  );
};

/**
 * Checks if an enumeration value if a string type enumeration.
 * If so, it returns that enumeration as is. Otherwise, it will
 * split the enum value on comma and return the result with the
 * `isFlags` value set to true.
 *
 * @param {Object} obj
 * @param {string} obj.lookupValue
 * @param {string} obj.resourceName
 * @param {string} obj.fieldName
 * @param {Object} obj.schema
 *
 * @returns {{parsedEnumValues: string[], isFlags?: boolean}}
 */
const processEnumerations = ({ lookupValue, schema, resourceName, fieldName }) => {
  const { isStringEnumeration } = schema?.definitions?.MetadataMap?.[resourceName]?.[fieldName]?.lookupValues?.[lookupValue] || {};
  const { isCollection } = schema?.definitions?.MetadataMap?.[resourceName]?.[fieldName] ?? {};
  // if enum is of string type, no need to split
  if (isStringEnumeration) {
    return { parsedEnumValues: [lookupValue] };
  }

  // if enum isn't string type but is a collection then no need for splitting
  if (isCollection) {
    return { parsedEnumValues: [lookupValue] };
  }

  // if enum contains commas and is not a string enum then it's split on commas
  // the caller can then match the separated enums with the metadata to check
  // the validity
  if (lookupValue?.includes(',')) {
    return { parsedEnumValues: lookupValue.split(','), isFlags: true };
  }

  return { parsedEnumValues: [lookupValue] };
};

/**
 * Adds custom handling for 'enum' type keywords. We have to remove
 * 'enum' before adding it again or else ajv throws an error.
 *
 * We need this because there is additional validation logic to be
 * done on enumerations that isn't performed by ajv by default.
 *
 * @param {{}} ajv
 */
const addCustomValidationForEnum = ajv => {
  ajv.removeKeyword('enum');

  ajv.addKeyword({
    keyword: 'enum',
    validate: function validate(schema, data, _, ctx) {
      const valid = [];
      const nestedPayloadProperties = ctx?.instancePath?.split('/')?.slice(1) || [];

      const resourceName = validationContext.getActiveResource();
      const version = validationContext.getVersion();
      const validationConfig = validationContext.getValidationConfig();
      const activeSchema = validationContext.getSchema();

      const { fieldName, sourceModel, sourceModelField } = parseNestedPropertyForResourceAndField({
        arr: nestedPayloadProperties,
        metadataMap: activeSchema?.definitions?.MetadataMap ?? {},
        parentResourceName: resourceName
      });

      if (typeof data === 'string') {
        // Process the string to convert it into an array based on the enum definitions.
        const { parsedEnumValues, isFlags } = processEnumerations({
          lookupValue: data,
          enums: schema,
          resourceName: sourceModel || resourceName,
          fieldName: sourceModelField || fieldName,
          schema: activeSchema
        });

        // Validate each item against the schema's enum
        for (const enumValue of parsedEnumValues) {
          const errorMessage = {
            keyword: 'enum',
            failedItemValue: enumValue,
            failedEnum: enumValue,
            params: {
              allowedValues: schema
            },
            message: VALIDATION_ERROR_MESSAGES.NOT_ADVERTISED_IN_METADATA
          };
          if (isFlags) {
            // if the enum is an OData isFlags enumeration, we should be validating it against the spec
            // TODO: we should be validating for OData simple identifier here. check the changes in https://github.com/RESOStandards/reso-certification-utils/pull/146
          }
          if (schema.includes(enumValue)) {
            valid.push(true);
          } else if (validationContext.getAcquisition() === 'rcf') {
            // RCF as-is (the DECLARED rcf path, never the presence heuristic): the Data Dictionary allows extension,
            // and an RCF submission carries no provider metadata for a value to be "advertised" against, so a value
            // outside the standard set is accepted, as a local field is. The DD-path rule (values must be advertised
            // in the provider's metadata) is untouched.
            valid.push(true);
          } else if (validationConfig?.[version]?.[sourceModel || resourceName]?.[sourceModelField || fieldName]?.[IGNORE_ENUMS]) {
            // The committee-approved carve-out in schema-validation-settings.json exempts this field's
            // enumerations from the advertised-values rule for THIS version, so the value is accepted and
            // nothing is reported — not an error, and no longer a warning either.
            //
            // It previously emitted "...were not advertised. This will fail in Data Dictionary 2.1", which
            // was false wherever it appeared. The settings file grants the identical exemption under both
            // "2.0" and "2.1", so the sentence predicted a failure in a version that exempts the field just
            // as the current one does — on a 2.1 run it told a vendor they would fail the version they were
            // being tested on. It carried real weight: in one run it accounted for all 2,259,945 warnings.
            //
            // Dropped rather than reworded (Josh, 2026-10-16): the deprecation it forward-references is not
            // arriving in any minor version, so there is no release in which the prediction becomes true.
            // The route to getting these values advertised is the Schools and Geographies work, which gives
            // them somewhere to be advertised — not a threatened future failure. A warning nobody can act
            // on is noise, and at this volume it buries the findings that do matter.
            valid.push(true);
          } else {
            // Collect the needed error data if validation fails
            valid.push(false);
            validate.errors = validate.errors ?? [];
            validate.errors.push(errorMessage);
          }
        }
      } else {
        // Non-string data should not be validated here; let other validations handle that.
        return true;
      }
      return valid.every(Boolean); // Only return true if all validations passed
    },
    errors: true // This option tells AJV to use custom errors collected in validate.errors
  });
};

const VALIDATION_ERROR_MESSAGES = Object.freeze({
  NO_CONTEXT_PROPERTY: 'No properties were found in the payload that match "@reso.context"',
  NOT_ADVERTISED_IN_METADATA: 'MUST be advertised in the metadata'
});

const SCHEMA_ERROR_KEYWORDS = Object.freeze({
  MAX_LENGTH: 'maxLength',
  MAXIMUM: 'maximum',
  ERROR_MESSAGE: 'errorMessage',
  ENUM: 'enum',
  ADDITIONAL_PROPERTIES: 'additionalProperties',
  TYPE: 'type',
  OBJECT: 'object',
  NULL: 'null'
});

/**
 * Returns a human-friendly type string that is used to create
 * the message in case of type failures.
 *
 * @param {*} value
 * @returns {'string'|'number'|'boolean'|'undefined'|'object'|'function'|'symbol'|'bigint'|'null'|'integer'|'array'|'decimal'}
 */
const determineType = value => {
  if (value === null) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return 'array';
  }

  // Distinguishing between integers and other numbers is not strictly possible in JS as all numbers are floating point
  // But we can use a simple workaround to make the distinction
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      return 'integer';
    } else {
      return 'decimal';
    }
  }

  // Other types (boolean and string) are covered by 'typeof'
  return typeof value;
};

/**
 * Adds error to cache in case we find a bad payload.
 *
 * @param {*} resource
 * @param {*} fileName
 * @param {*} message
 * @param {*} payloadErrors
 */
const addPayloadError = (resource, fileName, message, payloadErrors) => {
  resource = resource || '_INVALID_';
  if (!payloadErrors[resource]) {
    payloadErrors[resource] = {};
  }
  if (!payloadErrors[resource][message]) {
    payloadErrors[resource][message] = [];
  }
  payloadErrors[resource][message].push(fileName);
  return payloadErrors;
};

/**
 *
 * @param {string} field
 */
const normalizeAtField = (field = '') => {
  if (field?.startsWith('@')) return field.slice(1);
  if (!field?.includes('@')) return field;

  return field?.split('@')[0];
};

const getValidDataDictionaryVersions = () => Object.values(DATA_DICTIONARY_VERSIONS ?? {});
const isValidDataDictionaryVersion = (version = '') => getValidDataDictionaryVersions()?.includes(version);

/**
 * THE REPORT ORDER RULE of the schema findings report (the errors file and the warnings file): every name in it
 * (message, resource, field, lookup value, recorded value) and every list of record keys is sorted, comparing by
 * UTF-16 code unit (JavaScript's `<` on strings, which no locale changes). So the file does not depend on the order
 * the pages arrived in, or on which strategy's findings were merged first.
 *
 * They used to be in the order they were first met. This writer has no metadata to take an order from, and most of
 * what it names is exactly what the metadata does not list.
 *
 * One thing the rule cannot move: JavaScript lists an object's whole-number keys ("8", "10") first, in numeric
 * order, wherever they were inserted. A recorded value or lookup value that is a whole number therefore comes before
 * the others. That order is fixed by the names alone as well, so it is the same in every run.
 *
 * The properties of an entry are written in one order too (the lists below, then any other by name): a merged entry
 * and an unmerged one used to differ in it.
 */
const compareByCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const RESOURCE_PROPERTY_ORDER = ['fields', 'count', 'keyField', 'keys'];
const FIELD_PROPERTY_ORDER = [
  'count',
  'lookups',
  'sourceModel',
  'sourceModelField',
  'values',
  'valuesOmitted',
  'keyField',
  'keys',
  'parentKeyField',
  'parentKeys'
];

/** An object's entries by name, each value passed through `valueOf`. */
const sortedByName = (object = {}, valueOf = value => value) =>
  Object.fromEntries(
    Object.keys(object ?? {})
      .sort(compareByCodeUnit)
      .map(name => [name, valueOf(object[name])])
  );

/** A node's properties in the given order, then any other by name. A property the node does not have is not added. */
const inPropertyOrder = (node = {}, order = []) =>
  Object.fromEntries(
    [...order.filter(name => name in node), ...Object.keys(node).filter(name => !order.includes(name)).sort(compareByCodeUnit)].map(name => [
      name,
      node[name]
    ])
  );

/** A set of record keys, collected as the keys of a map, as a sorted list. */
const keyListOf = keys => Object.keys(keys ?? {}).sort(compareByCodeUnit);

/**
 * THE PARENT KEY RULE: a field that lists the keys of expanded records (the key field rule, see updateCacheAndStats)
 * also says which record each one was expanded from. `parentKeyField` names the key field of the requested resource
 * (Property: ListingKey), and `parentKeys` gives, for every key in the field's `keys`, the keys of its parents:
 *
 *   "keyField": "MediaKey",         "keys": ["m1", "m2"],
 *   "parentKeyField": "ListingKey", "parentKeys": { "m1": ["L1"], "m2": ["L1", "L2"] }
 *
 * A list, because one expanded record can be served under several parents. An empty list when no parent of that
 * record was served with a key value: the key is still listed, and no parent is made up for it. The parent is always
 * the record of the requested resource, since the validator files a finding at any depth on the first-level
 * expansion (parseNestedPropertyForResourceAndField resolves one level).
 *
 * The pairs are collected as the keys of a map, one `[expanded key, parent key]` pair each, written as JSON text, so
 * that a pair met twice is held once, two strategies' pairs unite as their keys do, and no key served by a provider
 * is ever used as a property name on its own.
 */
const parentPairOf = (key, parentKey) => JSON.stringify([String(key), String(parentKey)]);

/** The report's `parentKeys`: every listed key with the sorted list of its parents' keys, in the order of the keys. */
const parentKeysOf = (keys, pairs) => {
  const parents = Object.keys(pairs ?? {})
    .map(pair => JSON.parse(pair))
    .reduce((byKey, [key, parentKey]) => byKey.set(key, [...(byKey.get(key) ?? []), parentKey]), new Map());
  return Object.fromEntries(keyListOf(keys).map(key => [key, (parents.get(key) ?? []).sort(compareByCodeUnit)]));
};

const fieldInReportOrder = field =>
  field && typeof field === 'object'
    ? inPropertyOrder(
      {
        ...field,
        ...(field.lookups ? { lookups: sortedByName(field.lookups) } : {}),
        ...(field.values ? { values: sortedByName(field.values) } : {}),
        // the keys of the expanded records this field brought in
        ...(field.keys ? { keys: keyListOf(field.keys) } : {}),
        // and, for each of them, the keys of the records it was expanded from (the parent key rule)
        ...(field.parentKeys ? { parentKeys: parentKeysOf(field.keys, field.parentKeys) } : {})
      },
      FIELD_PROPERTY_ORDER
    )
    : field;

/**
 * A findings cache (`{ [message]: { resources: { [resourceName]: entry } } }`) in the report order.
 * @param {Object} cache the error or warnings cache
 * @param {Object} options
 * @param {boolean} options.withKeyList whether every entry gets a `keys` list (the errors section always had one,
 *   empty when no key was recorded; the warnings section never did)
 */
const cacheInReportOrder = (cache, { withKeyList }) =>
  sortedByName(cache ?? {}, value =>
    inPropertyOrder(
      {
        ...value,
        resources: sortedByName(value?.resources ?? {}, resource =>
          inPropertyOrder(
            {
              ...resource,
              ...(resource?.fields ? { fields: sortedByName(resource.fields, fieldInReportOrder) } : {}),
              ...(withKeyList || resource?.keys ? { keys: keyListOf(resource?.keys) } : {})
            },
            RESOURCE_PROPERTY_ORDER
          )
        )
      },
      ['resources']
    )
  );

/**
 * The record keys of a finding are collected as the keys of a map and reported as a list: the entry's own (the
 * requested resource's records) and each field's (the records an expansion brought in, each with the keys of its
 * parents: the parent key rule). A field with no keys keeps the shape it had. Everything comes out in the report
 * order.
 */
const changeKeyMapToList = errorCache => cacheInReportOrder(errorCache, { withKeyList: true });

/**
 * Combines results from one or more validations into one object.
 *
 * @param {Object} obj
 * @param {{}} obj.errorCache
 * @param {{}} obj.warningsCache
 * @param {{totalWarnings: number, totalErrors: number}} obj.stats
 * @param {String} obj.version
 * @returns {Object} Consolidated error and warning report
 */
/** How many DISTINCT offending values to record per field on a type-mismatch finding.
 *  An enum field's values come from a picklist and stay small; a type error can be on free text, so the
 *  distinct set is unbounded and an uncapped tally could put hundreds of thousands of strings in a report.
 *
 *  WHICH values are recorded once a field has more than this many, THE SAMPLE RULE: the ones that sort first,
 *  comparing the recorded strings by UTF-16 code unit (JavaScript's `<` on strings, which no locale changes). So
 *  the list is decided by the values themselves and never by the order the records arrive in. It used to be the
 *  first 25 met, which made the list, its counts and `valuesOmitted` a record of the arrival order. See
 *  recordFailedValue. */
const MAX_SCHEMA_VALUES_RECORDED = 25;

/**
 * The sample rule applied to a list that may hold more than the cap: the MAX_SCHEMA_VALUES_RECORDED values that sort
 * first. For merging the lists of several strategies, which may have met different records: each lists the values
 * that sort first of what it met, so the ones that sort first of all the lists together are the ones that sort first
 * of everything the strategies met, each still with its full count.
 *
 * @param {Object} values `{ [value]: { count } }`
 * @returns the same object when it is within the cap, otherwise a new one holding the values that sort first
 */
const firstValuesByRule = (values = {}) => {
  const listed = Object.keys(values);
  return listed.length <= MAX_SCHEMA_VALUES_RECORDED
    ? values
    : Object.fromEntries(
      listed
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, MAX_SCHEMA_VALUES_RECORDED)
        .map(value => [value, values[value]])
    );
};

/**
 * Records one occurrence of an offending value on a field's node, under the sample rule above.
 *
 * The node holds at most MAX_SCHEMA_VALUES_RECORDED values at any moment, so memory stays bounded however many
 * distinct values a field has. When a new value arrives at a full list, it takes the place of the listed value that
 * sorts last if it sorts before it, and that value's occurrences move to `valuesOmitted`; otherwise the new
 * occurrence is omitted.
 *
 * Why every listed count is the value's FULL count: the value that sorts last only ever moves earlier. A value turned
 * away, or dropped, sorts after it and so can never be listed later; a value that is listed was therefore listed from
 * its first occurrence, and every one of its occurrences was counted.
 *
 * `valuesOmitted` is, as before, the number of OCCURRENCES whose value is not listed, so the listed counts and it
 * add up to the field's count.
 *
 * @param {{values?: Object, valuesOmitted?: number}} node the field's node in the cache
 * @param {String} key the offending value as recorded
 */
const recordFailedValue = (node, key) => {
  if (!node.values) node.values = {};

  if (node.values[key]) {
    node.values[key].count++;
    return;
  }

  const listed = Object.keys(node.values);
  if (listed.length < MAX_SCHEMA_VALUES_RECORDED) {
    node.values[key] = { count: 1 };
    return;
  }

  const last = listed.reduce((a, b) => (a > b ? a : b));
  if (key < last) {
    node.valuesOmitted = (node.valuesOmitted ?? 0) + node.values[last].count;
    delete node.values[last];
    node.values[key] = { count: 1 };
  } else {
    node.valuesOmitted = (node.valuesOmitted ?? 0) + 1;
  }
};

const combineErrors = ({ errorCache, warningsCache, stats, version }) => {
  return {
    description: 'RESO Common Format Schema Validation Summary',
    generatedOn: new Date().toISOString(),
    version,
    totalErrors: stats.totalErrors,
    totalWarnings: stats.totalWarnings,
    errors: changeKeyMapToList(errorCache),
    warnings: cacheInReportOrder(warningsCache, { withKeyList: false })
  };
};

const capitalizeAjvMessage = (message, isWarning) => {
  // if the error/warning message does not start with one of the following strings
  // then it starts with modals like `Must` or `Should` which we want to emphasize on
  // so we make them upper case. Messages that start with an article or a proper noun already read as a
  // sentence on either severity ("The @reso.context value MUST …", "RCF payloads MUST …"): the modal inside
  // them carries the emphasis, so they are left alone whether they land as warnings or errors.
  const SENTENCE_PREFIXES = ['The', 'RCF'];
  const ERROR_MESSAGE_PREFIX = 'Fields';

  const untouched = SENTENCE_PREFIXES.some(prefix => message.startsWith(prefix)) || (!isWarning && message.startsWith(ERROR_MESSAGE_PREFIX));
  return untouched ? message : message.slice(0, message.indexOf(' ')).toUpperCase() + message.slice(message.indexOf(' '), message.length);
};

/**
 *
 * @param {Object} obj
 * @param {{}} obj.cache
 * @param {String} obj.resourceName
 * @param {String} obj.failedItemName
 * @param {String} obj.message
 * @param {String} obj.fileName
 * @param {String} obj.sourceModel
 * @param {String} obj.sourceModelField
 * @param {String | null} obj.keyField
 * @param {String | null} obj.keyFieldValue
 * @param {String | null} obj.parentKeyField for an expanded record, the key field of the requested resource
 * @param {String | null} obj.parentKeyFieldValue for an expanded record, the key of the record it was expanded from
 * @param {String?} obj.failedEnum
 * @param {{totalErrors: Number, totalWarnings: Number}} obj.stats
 * @param {boolean} obj.isWarning
 *
 * @description Updates the cache with a new error message and increments the error/warnging counts
 */
const updateCacheAndStats = ({
  cache,
  resourceName,
  failedItemName,
  message,
  fileName,
  stats,
  isWarning,
  sourceModel,
  sourceModelField,
  keyField,
  keyFieldValue,
  parentKeyField,
  parentKeyFieldValue,
  failedEnum,
  failedTypeValue
}) => {
  const filePath = fileName;
  if (isReservedKey(filePath)) {
    return;
  }

  message = capitalizeAjvMessage(message, isWarning);

  if (!cache[message]) {
    cache[message] = { resources: {} };
  }

  if (!cache[message]?.resources?.[resourceName]) {
    cache[message].resources[resourceName] = {
      fields: {},
      count: 1
    };
  } else {
    cache[message].resources[resourceName].count++;
  }
  // Whose record the finding is on. A finding inside an expanded record is filed under the requested resource, on
  // the field that expands it, and carries the expanded resource in `sourceModel`.
  //
  // THE KEY FIELD RULE: a record's key is listed under the key field of the resource the record belongs to.
  //   - A record of the requested resource: the entry's own `keyField` and `keys` (Property: ListingKey).
  //   - An expanded record: `keyField` and `keys` on the entry's field for that expansion (Media: MediaKey). See
  //     the end of this function.
  // The entry used to hold one `keyField` for both, taken from whichever finding arrived first, so the same run
  // labeled its keys `ListingKey` or `MediaKey` by the order of its pages, and one kind of key always sat under
  // the other's name.
  const isExpandedRecord = !!sourceModel;
  const resource = cache[message].resources[resourceName];
  if (!isExpandedRecord) {
    if (!resource?.keyField && keyField) {
      resource.keyField = keyField;
      resource.keys = {};
    }
    if (keyFieldValue && resource.keys) {
      resource.keys[keyFieldValue] = true;
    }
  }

  if (!cache[message].resources[resourceName].fields[failedItemName]) {
    cache[message].resources[resourceName].fields[failedItemName] = { lookups: {} };
  }

  const field = cache[message].resources[resourceName].fields[failedItemName];
  if (failedEnum !== null && failedEnum !== undefined) {
    if (sourceModel && !field.sourceModel) {
      field.sourceModel = sourceModel;
    }
    if (sourceModelField && !field.sourceModelField) {
      field.sourceModelField = sourceModelField;
    }
    if (!cache[message].resources[resourceName].fields[failedItemName].lookups[failedEnum]) {
      const error = {
        count: 1
      };
      cache[message].resources[resourceName].fields[failedItemName].lookups[failedEnum] = error;
    } else {
      cache[message].resources[resourceName].fields[failedItemName].lookups[failedEnum].count++;
    }
  } else {
    if (!field?.count) {
      const error = {
        count: 1,
        ...(sourceModel && { sourceModel }),
        ...(sourceModelField && { sourceModelField })
      };
      cache[message].resources[resourceName].fields[failedItemName] = error;
    } else {
      cache[message].resources[resourceName].fields[failedItemName].count++;
    }

    // Record WHICH value failed, not only how many did. The value was computed to build the message
    // ("...but found string") and then discarded, so a report could say "56 strings in CeilingHeight" and
    // leave an operator unable to act on it: "", "8.5" and "N/A" are three different conversations with a
    // provider. `failedTypeValue` is a dedicated channel rather than a reuse of `failedItemValue`, because
    // other keywords deliberately blank that field (`additional-properties` sets it to '') and must not
    // start recording values. Note this runs AFTER the node above is replaced, not before, or it would be
    // dropped by that replacement.
    if (failedTypeValue !== undefined) {
      const node = cache[message].resources[resourceName].fields[failedItemName];
      const key =
        failedTypeValue === null || typeof failedTypeValue !== 'object'
          ? String(failedTypeValue)
          : Array.isArray(failedTypeValue)
            ? '(array)'
            : '(object)';
      recordFailedValue(node, key);
    }
  }

  // The key field rule, for an expanded record: its key goes on the field that expands it, under its own key field.
  // After the branches above, which may replace the field's node.
  if (isExpandedRecord && keyField) {
    const node = cache[message].resources[resourceName].fields[failedItemName];
    if (!node.keyField) {
      node.keyField = keyField;
      node.keys = {};
    }
    if (keyFieldValue) {
      node.keys[keyFieldValue] = true;
    }

    // The parent key rule: the expanded record's key is paired with the key of the record it was expanded from.
    // Added beside `keyField` and `keys`, which stay as they were. An expanded record with no key value lists
    // nothing, as before; one whose parent has no key value is listed in `keys` with no pair.
    if (parentKeyField) {
      if (!node.parentKeyField) {
        node.parentKeyField = parentKeyField;
        node.parentKeys = {};
      }
      if (keyFieldValue && parentKeyFieldValue) {
        node.parentKeys[parentPairOf(keyFieldValue, parentKeyFieldValue)] = true;
      }
    }
  }

  if (isWarning) {
    stats.totalWarnings++;
  } else {
    stats.totalErrors++;
  }
};

/**
 * TODO
 * @param {Object} obj
 * @param {{}} obj.payload
 * @param {string} obj.resource
 * @param {string} obj.version
 *
 * @returns If the urn is a RESO urn this returns the resource and version parsed from that else returns the resource and version that was passed in.
 */
const getResourceAndVersion = ({ payload, resource, version }) => {
  if (payload['@reso.context']) {
    const { resource: parsedResource, version: parsedVersion } = parseResoUrn(payload['@reso.context']);
    return {
      resource: parsedResource,
      version: parsedVersion
    };
  } else {
    return {
      resource,
      version
    };
  }
};

/**
 *
 * @param {{params?: {limit?: number}}} limitObject The AJV limit object
 * @param {*} isRCF Boolean Value specifying RCF or DD testing mode
 */
const getMaxLengthMessage = (limitObject, isRCF) => {
  const limit = limitObject?.params?.limit || 0;
  if (isRCF) {
    return `SHOULD have a maximum suggested length of ${limit} characters`;
  } else {
    return `MUST have a maximum advertised length of ${limit} characters`;
  }
};

const keyifyResourceName = resourceName => {
  return resourceName.trim() + 'Key';
};

const getKeyFieldForResource = resourceName => {
  switch (resourceName) {
  case 'Property':
    return 'ListingKey';
  case 'Contacts':
  case 'ContactListingNotes':
    return 'ContactKey';
  case 'InternetTracking':
    return 'EventKey';
  case 'InternetTrackingSummary':
    return 'ListingId';
  case 'OUID':
    return 'OrganizationUniqueIdKey';
  case 'Queue':
    return 'QueueTransactionKey';
  case 'PropertyGreenVerification':
    return 'GreenBuildingVerificationKey';
  case 'PropertyRooms':
    return 'RoomKey';
  case 'PropertyUnitTypes':
    return 'UnitTypeKey';
  case 'EntityEvent':
    return 'EntityEventSequence';
  case 'MemberAssociation':
  case 'OfficeAssociation':
    return 'AssociationKey';
  case 'TransactionManagement':
    return 'TransactionKey';
  case 'Rules':
    return 'RuleKey';
  case 'Teams':
    return 'TeamKey';
  case 'TeamMembers':
    return 'TeamMemberKey';
  case 'PropertyPowerProduction':
    return 'PowerProductionKey';
  case 'PropertyPowerStorage':
    return 'PowerStorageKey';
  default:
    return keyifyResourceName(resourceName);
  }
};

const getValueForKeyField = ({ keyField, payload, index, expansionIndex, expansionField, isExpansion }) => {
  if (isExpansion) {
    if (index != null) {
      let keyValue;
      if (expansionIndex != null) {
        keyValue = payload?.value?.[index]?.[expansionField]?.[expansionIndex]?.[keyField];
      } else {
        keyValue = payload?.value?.[index]?.[expansionField]?.[keyField];
      }
      if (keyValue) return keyValue;
    }
  } else {
    if (index != null) {
      const keyValue = payload?.value?.[index]?.[keyField];
      if (keyValue) {
        return keyValue;
      }
    }
  }
  return null;
};

const chunkPayload = payload => {
  const CHUNK_SIZE = 10;
  let i = 0;
  if (Array.isArray(payload?.value)) {
    const chunked = payload.value.reduce(
      (acc, curr) => {
        if (i === CHUNK_SIZE) {
          const arr = new Array(CHUNK_SIZE);
          arr[0] = curr;
          acc.push({ ...payload, value: arr });
          i = 1;
        } else {
          const last = acc.at(-1);
          last.value[i++] = curr;
        }
        return acc;
      },
      [{ ...payload, value: new Array(CHUNK_SIZE) }]
    );
    return chunked.map(chunk => {
      chunk.value = chunk.value.filter(Boolean);
      return chunk;
    });
  } else return [payload];
};

module.exports = {
  processFiles,
  readFile,
  createDirectoryIfNotPresent,
  writeFile,
  parseNestedPropertyForResourceAndField,
  addCustomValidationForEnum,
  VALIDATION_ERROR_MESSAGES,
  SCHEMA_ERROR_KEYWORDS,
  determineType,
  addPayloadError,
  normalizeAtField,
  getValidDataDictionaryVersions,
  isValidDataDictionaryVersion,
  combineErrors,
  updateCacheAndStats,
  getResourceAndVersion,
  getMaxLengthMessage,
  getKeyFieldForResource,
  getValueForKeyField,
  isReservedKey,
  chunkPayload,
  changeKeyMapToList,
  firstValuesByRule
};
