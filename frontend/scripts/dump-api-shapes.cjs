// [08] Describe the hand-maintained wire types using tsc's resolved types.
const path = require('node:path');
const ts = require('typescript');

const files = ['types.ts', 'time-edits.ts', 'agent-types.ts'].map(
  file => path.join(__dirname, '../src/api', file),
);
const program = ts.createProgram(files, { strict: true, target: ts.ScriptTarget.ES2022 });
const checker = program.getTypeChecker();

function values(type) {
  const parts = type.isUnion() ? type.types : [type];
  const defined = parts.filter(part => !(part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
  const isBooleanLiteral = part => (part.flags & ts.TypeFlags.BooleanLiteral) !== 0;
  // The compiler represents plain boolean as the union of both boolean literals.
  const plainBoolean = defined.length === 2 && defined.every(isBooleanLiteral);
  const literalOnly = !plainBoolean && defined.every(part => part.isLiteral() || isBooleanLiteral(part));
  const literals = literalOnly ? defined.map(part => part.value ?? (part.intrinsicName === 'true')) : [];
  return {
    nullable: parts.some(part => (part.flags & ts.TypeFlags.Null) !== 0),
    literals,
  };
}

function describeObject(type, source, unionBranch = false) {
  const fields = [];
  for (const symbol of checker.getPropertiesOfType(type)) {
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0] ?? source;
    const fieldType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
    const optional = (symbol.flags & ts.SymbolFlags.Optional) !== 0;
    // Optional never forbids the field in this union branch on the wire.
    if (unionBranch && optional && (fieldType.flags & (ts.TypeFlags.Never | ts.TypeFlags.Undefined))) continue;
    fields.push([symbol.name, { optional, ...values(fieldType) }]);
  }
  const stringIndex = checker.getIndexTypeOfType(type, ts.IndexKind.String);
  return {
    props: Object.fromEntries(fields),
    allowsExtraFields: stringIndex !== undefined && (stringIndex.flags & ts.TypeFlags.Never) === 0,
  };
}

function describe(type, source) {
  if (type.isUnion() && type.types.every(part => (part.flags & ts.TypeFlags.Object) || part.isIntersection())) {
    return { union: type.types.map(part => describeObject(part, source, true)) };
  }
  if ((type.flags & ts.TypeFlags.Object) || type.isIntersection()) {
    return describeObject(type, source);
  }
  return { alias: values(type) };
}

const shapes = {};
for (const file of files) {
  const source = program.getSourceFile(file);
  for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface)) {
      shapes[exported.name] = describe(checker.getDeclaredTypeOfSymbol(symbol), source);
    }
  }
}

process.stdout.write(JSON.stringify(shapes));
