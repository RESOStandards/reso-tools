# @reso-standards/odata-expression-parser

Stand-alone, zero-dependency library for parsing OData 4.01 `$filter`, `$expand` and `$search` expressions into typed ASTs (abstract syntax trees). Used by both [`@reso-standards/reso-client`](https://tools.reso.org/packages/reso-client/) for query validation and [`@reso-standards/reso-reference-server`](https://tools.reso.org/packages/reso-reference-server/) for SQL WHERE clause generation and multi-level navigation property expansion.

> **[User Guide](https://tools.reso.org/guides/odata-expression-parser/)** – a task-oriented walk-through with realistic examples.

## Install

```bash
npm install @reso-standards/odata-expression-parser
```

Or work from the [`reso-tools`](https://github.com/RESOStandards/reso-tools) monorepo:

```bash
git clone https://github.com/RESOStandards/reso-tools.git
cd reso-tools/odata-expression-parser
npm install
```

This package has no sibling dependencies – `npm install` just runs. To bootstrap every package at once, run `npm run bootstrap` from the repo root instead.

## Usage

```typescript
import { parseFilter } from "@reso-standards/odata-expression-parser";

const ast = parseFilter("ListPrice gt 200000 and contains(City, 'Austin')");

console.log(ast);
// {
//   type: "logical",
//   operator: "and",
//   left: {
//     type: "comparison",
//     operator: "gt",
//     left: { type: "property", name: "ListPrice" },
//     right: { type: "literal", value: 200000, dataType: "number" }
//   },
//   right: {
//     type: "function",
//     name: "contains",
//     args: [
//       { type: "property", name: "City" },
//       { type: "literal", value: "Austin", dataType: "string" }
//     ]
//   }
// }
```

## Supported Features

### Comparison Operators

`eq`, `ne`, `gt`, `ge`, `lt`, `le`, `has`, `in`

```
ListPrice gt 200000
City eq 'Austin'
StandardStatus has 'Active'
City in ('Austin', 'Dallas', 'Houston')
```

### Logical Operators

`and`, `or`, `not`

```
ListPrice gt 200000 and City eq 'Austin'
not contains(City, 'Test')
(ListPrice gt 100000 or BedroomsTotal ge 3) and City eq 'Austin'
```

### Arithmetic Operators

`add`, `sub`, `mul`, `div`, `mod`, `divby`

```
ListPrice add 1000 gt 300000
ListPrice divby 1000 lt 500
```

### String Functions

`contains`, `startswith`, `endswith`, `length`, `indexof`, `substring`, `tolower`, `toupper`, `trim`, `concat`, `matchesPattern`

```
contains(City, 'Aus')
startswith(PostalCode, '787')
tolower(City) eq 'austin'
length(City) gt 5
concat(City, ', TX')
```

### Date/Time Functions

`year`, `month`, `day`, `hour`, `minute`, `second`, `fractionalseconds`, `totalseconds`, `date`, `time`, `totaloffsetminutes`, `now`, `maxdatetime`, `mindatetime`

```
year(ModificationTimestamp) eq 2024
month(CloseDate) ge 6
```

### Math Functions

`round`, `floor`, `ceiling`

```
round(ListPrice) eq 250000
floor(Latitude) eq 30
```

### Type Functions

`cast`, `isof`

### Lambda Operators

`any`, `all` with variable binding

```
Rooms/any(r: r/Area gt 200)
Tags/all(t: t eq 'luxury')
```

### Literal Types

- Strings: `'Austin'`
- Numbers: `200000`, `3.14`, and integers up to `Edm.Int64` such as `16306586587758593` (see [Integers Above 2^53](#integers-above-253))
- Booleans: `true`, `false`
- Null: `null`
- Dates: `2024-01-15`
- DateTimeOffset: `2024-01-15T10:30:00Z`
- TimeOfDay: `10:30:00`
- Duration: `duration'PT12H30M'`
- GUID: `01234567-89ab-cdef-0123-456789abcdef`
- Enum: `Namespace.EnumType'Value'`

## AST Node Types

The parser produces a `FilterExpression` discriminated union:

| Node Type | Description |
|-----------|-------------|
| `ComparisonExpr` | Binary comparison (`eq`, `ne`, `gt`, etc.) |
| `LogicalExpr` | Binary logical (`and`, `or`) |
| `NotExpr` | Unary logical negation |
| `ArithmeticExpr` | Binary arithmetic (`add`, `sub`, etc.) |
| `FunctionCallExpr` | Built-in function call |
| `LambdaExpr` | Lambda expression (`any`/`all`) |
| `LiteralExpr` | Literal value with data type |
| `PropertyExpr` | Property path reference |
| `CollectionExpr` | Collection of expressions (for `in` operator) |

### Integers Above 2^53

A number literal becomes a `LiteralExpr` whose `value` is a JavaScript number, which holds integers exactly only up to
`Number.MAX_SAFE_INTEGER` (2^53 - 1). An `Edm.Int64` reaches 9223372036854775807, so an integer literal outside the
safe range also carries its digits in `exact`:

```typescript
parseFilter('EntityEventSequence gt 200000').right;
// { type: 'literal', value: 200000, dataType: 'number' }  (unchanged: no `exact`)

parseFilter('EntityEventSequence gt 16306586587758593').right;
// { type: 'literal', value: 16306586587758592, dataType: 'number', exact: '16306586587758593' }
```

`exact` is a string in canonical form (an optional `-`, no leading zeros), so the AST stays plain JSON. Read it with
`BigInt(literal.exact)` when the comparison has to be exact; `value` is the nearest number, as it was before `exact`
existed. Integers within the safe range and numbers with a fraction never carry it. `astToFilterString` writes
`exact` back, so a round trip keeps every digit.

## AST Serializer

Convert an AST back to a canonical OData `$filter` string with `astToFilterString`:

```typescript
import { parseFilter, astToFilterString } from '@reso-standards/odata-expression-parser';

const ast = parseFilter("ListPrice gt 200000 and contains(City, 'Austin')");
const roundTripped = astToFilterString(ast);
// → "ListPrice gt 200000 and contains(City, 'Austin')"
```

Handles all node types: comparison, logical, not, arithmetic, function, lambda, literal, property and collection.

## $expand Parser

Parse `$expand` expressions into a structured tree with `parseExpand`. Supports nested (multi-level) expansion, inline query options and `$levels`.

```typescript
import { parseExpand } from '@reso-standards/odata-expression-parser';

// Simple expansion
parseExpand('Media');
// → [{ property: "Media", options: {} }]

// With inline query options
parseExpand('Media($select=MediaURL;$top=5)');
// → [{ property: "Media", options: { $select: "MediaURL", $top: 5 } }]

// Multi-level (nested) expansion
parseExpand('Rooms($expand=Media($select=MediaURL)),BuyerAgent');
// → [
//   { property: "Rooms", options: {
//       $expand: [{ property: "Media", options: { $select: "MediaURL" } }]
//   }},
//   { property: "BuyerAgent", options: {} }
// ]

// $levels support
parseExpand('Children($levels=3)');
// → [{ property: "Children", options: { $levels: 3 } }]

parseExpand('Children($levels=max)');
// → [{ property: "Children", options: { $levels: "max" } }]
```

### Supported $expand Options

| Option | Type | Example |
|--------|------|---------|
| `$select` | string | `Media($select=MediaURL,MediaKey)` |
| `$filter` | string | `Media($filter=MediaType eq 'Photo')` |
| `$search` | string | `Media($search=kitchen)` |
| `$orderby` | string | `Media($orderby=Order asc)` |
| `$top` | number | `Media($top=5)` |
| `$skip` | number | `Media($skip=10)` |
| `$count` | boolean | `Media($count=true)` |
| `$expand` | nested | `Rooms($expand=Media)` |
| `$levels` | number or "max" | `Children($levels=3)` |

### ExpandExpression Type

```typescript
interface ExpandExpression {
  readonly property: string;
  readonly options: ExpandQueryOptions;
}

interface ExpandQueryOptions {
  readonly $select?: string;
  readonly $filter?: string;
  readonly $search?: string;
  readonly $orderby?: string;
  readonly $top?: number;
  readonly $skip?: number;
  readonly $count?: boolean;
  readonly $expand?: ReadonlyArray<ExpandExpression>;
  readonly $levels?: number | 'max';
}
```

## $search Parser

Parse a `$search` expression with `parseSearch` (the OData 4.01 ABNF `searchExpr` rule). Words and double-quoted phrases combine with `NOT`, `AND` (or a space) and `OR`, grouped with parentheses and evaluated in the order grouping, `NOT`, `AND`, `OR`. What a term matches is up to the service.

```typescript
import { parseSearch } from '@reso-standards/odata-expression-parser';

parseSearch('"business case" OR roadmap');
// → { type: "or",
//     left: { type: "term", value: "business case", phrase: true },
//     right: { type: "term", value: "roadmap", phrase: false } }

parseSearch('mountain bike NOT clothing');
// → { type: "and",
//     left: { type: "and", left: { type: "term", value: "mountain", ... }, right: { type: "term", value: "bike", ... } },
//     right: { type: "not", operand: { type: "term", value: "clothing", ... } } }
```

- `AND`, `OR` and `NOT` are operators only where the grammar puts them, and only in capitals. Elsewhere they are words: `$search=rock and roll` searches for three words.
- A single-quoted expression, `'busin'`, is the incomplete form sent for type-ahead. It is read as one phrase, with doubled single quotes inside read as one.
- A malformed expression (an unmatched parenthesis, an unterminated or empty phrase, a semicolon) throws an error that `isSearchParseError` recognizes.

```typescript
type SearchExpression =
  | { readonly type: 'term'; readonly value: string; readonly phrase: boolean }
  | { readonly type: 'not'; readonly operand: SearchExpression }
  | { readonly type: 'and' | 'or'; readonly left: SearchExpression; readonly right: SearchExpression };
```

## Literals by Edm Type

How a value is written in a URL depends on its Edm type, and these functions are the one place that rule lives:
`@reso-standards/reso-client` writes keys with them and the RESO reference server reads keys with them. They follow
OData URL Conventions 2.1 and 2.2 and the ABNF, which say the same in OData 4.0 and 4.01.

```typescript
import { encodeLiteral, formatKeyPredicate, formatLiteral, parseKeyPredicate, parseLiteral } from '@reso-standards/odata-expression-parser';

formatLiteral(16306586587758593n, 'Edm.Int64'); // 16306586587758593  (a number is never quoted)
formatLiteral("O'Neil", 'Edm.String');          // 'O''Neil'           (a single quote is doubled)
formatKeyPredicate('Smartphone/Tablet', 'Edm.String'); // ('Smartphone%2FTablet')
formatLiteral('P1D', 'Edm.Duration');           // duration'P1D'
parseLiteral('9223372036854775808', 'Edm.Int64'); // { ok: false, problem: 'range' }
parseKeyPredicate('%27O%27%27Neil%27', 'ListingKey', 'Edm.String'); // { ok: true, value: "O'Neil" }
```

- `formatLiteral(value, type)` writes a literal without percent-encoding, for an expression that is encoded as a
  whole; `encodeLiteral(value, type)` encodes the text inside the quotes for a URL path; `formatKeyPredicate` wraps it
  in parentheses; `formatLiteralList` writes a list for the `in` operator.
- `parseLiteral(literal, type)` reads a literal that has already been percent-decoded; `parseKeyPredicate(encoded,
  keyField, type)` decodes once and reads `literal` or `KeyField=literal`. An integer is range-checked and returned in
  canonical form, exactly, at any size.
- Where OData 4.0 and 4.01 differ, values are written in the form both read: a duration with its `duration` prefix, an
  enumeration value with its type name. Reading accepts the 4.01 forms.
- `literalForm`, `isIntegerType`, `isNumericType`, `integerRange`, `isValidLiteral` and `keyFromEntityUrl` answer the
  questions around them.

## Development

```bash
npm install
npm run build
npm test        # 192 tests
```

## License

See [LICENSE](https://github.com/RESOStandards/reso-tools/blob/main/LICENSE) in the repository root.
