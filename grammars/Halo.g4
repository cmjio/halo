grammar Halo;

// ============================================================
// Parser rules
// ============================================================

program: declaration* EOF;

declaration: useDecl | policyDecl | toolDecl | storeDecl | schemaDecl | agentDecl | pipelineDecl;

// Identifiers plus soft keywords. Used wherever a name cannot be confused with
// a declaration keyword: named-arg keys, method names, context path segments.
name
    : IDENTIFIER
    | 'policy' | 'tool' | 'store' | 'schema' | 'agent' | 'pipeline'
    | 'equips' | 'requires' | 'system' | 'context' | 'yield' | 'listen' | 'loop' | 'as'
    | 'each' | 'in' | 'else' | 'use' | 'with' | 'within'
    ;

dottedId: IDENTIFIER ('.' pathPart)*;

// A path segment: a name, or a list index (`items.0.title`).
pathPart: name | NUMBER;

// ── Imports ──
// `use "./shared.halo" { Careful }`, `use "@acme/support-kit" { Triage as AcmeTriage } with models(fast: anthropic/claude-haiku-4-5)`.
// The `models` after `with` is checked by the parser (it is an IDENTIFIER here so `models.fast` stays a dotted name).
useDecl: 'use' STRING ('{' (useItem (',' useItem)* ','?)? '}')? ('with' IDENTIFIER '(' modelBinding (',' modelBinding)* ','? ')')?;

useItem: IDENTIFIER ('as' IDENTIFIER)?;

modelBinding: name ':' modelRef;

// ── Policies ──
policyDecl: 'policy' IDENTIFIER ':' policyRule ('&' policyRule)*;

policyRule: IDENTIFIER '(' callArgs? ')';

// ── Tools & Stores ──
// Rules after the provider narrow the tool's arguments: Fixed, Match, Locked, Unlocked.
toolDecl: 'tool' IDENTIFIER ':' IDENTIFIER '(' callArgs? ')' ('&' policyRule)*;

storeDecl: 'store' IDENTIFIER ':' IDENTIFIER '(' callArgs? ')';

// ── Schemas ──
// `schema Profile { name: String, nick: String? }`, or a name for a type: `schema Severity = "low" | "high"`, `schema Verdict = Approved | Rejected`.
schemaDecl: 'schema' IDENTIFIER ('{' (schemaField ','?)* '}' | '=' typeExpr);

schemaField: name ':' typeExpr;

// ── Agents ──
agentDecl: directive* 'agent' IDENTIFIER '[' modelRef (',' modelParam)* ','? ']' agentModifier*;

modelRef: MODEL_REF | STRING | dottedId;

modelParam: name ':' value;

agentModifier
    : 'equips' IDENTIFIER (',' IDENTIFIER)*      # equipsModifier
    | 'requires' IDENTIFIER (',' IDENTIFIER)*    # requiresModifier
    | 'system' (STRING | TRIPLE_STRING)          # systemModifier
    ;

// ── Directives ──
directive: '@' name ('(' (directiveArg (',' directiveArg)*)? ')')?;

directiveArg: literal | MODEL_REF | dottedId;

// ── Pipelines ──
// `requires` names policies that apply to every agent call made in the pipeline (and in the pipelines it calls).
pipelineDecl: directive* 'pipeline' IDENTIFIER '(' paramList? ')' ('->' typeExpr)? pipelineRequires? ':' pipeline;

pipelineRequires: 'requires' IDENTIFIER (',' IDENTIFIER)*;

paramList: param (',' param)* ','?;

param: IDENTIFIER ':' typeExpr;

// A type: `String`, `Array<String>`, `Map<String, Number>`, `String?` (may be missing or null),
// `"low" | "high"` (one of these strings), `Approved | Rejected` (one of these schemas).
// A `?` ends the whole type. Write a space after each `|` (`|"` and `|B` read as a mistyped operator).
typeExpr: typeTerm ('|' typeTerm)* '?'?;

typeTerm: typeRef | STRING;

typeRef: dottedId ('<' typeExpr (',' typeExpr)* '>')?;

// ── Pipeline ──
pipeline
    : expression pipelineOp*
    | pipelineOp+
    ;

pipelineOp
    : PIPE callExpr scopeClause? binding?                        # pipeOp
    | GATE '(' condExpr ')' '=>'?                                # gateOp
    | GATE '{' branchArm (',' branchArm)* ','? '}' binding?      # branchOp
    | INTERRUPT 'yield' '(' callArgs? ')' binding?               # interruptOp
    | FANOUT '{' fanoutItem (',' fanoutItem)* ','? '}' binding?  # fanoutOp
    | FANOUT 'each' '(' IDENTIFIER 'in' callValue (',' callArgs)? ')' '=>' callExpr scopeClause? binding?  # eachOp
    | LISTEN 'listen' '(' callValue ')' binding?                 # listenOp
    | LOOP 'loop' '(' IDENTIFIER ',' loopCondition (',' callArgs)? ')' binding?  # loopOp
    ;

// `loop(Coder, (context.data.tests.exitCode != 0))`, the same form a gate takes. A quoted condition
// (`"context.data.tests.exitCode != 0"`) is the older spelling and still works.
loopCondition: '(' condExpr ')' | STRING | TRIPLE_STRING;

binding: 'as' name;

// `within BillingOnly` (a declared policy) or `within t.scope` / `within context.data.plan.0.scope`
// (a value from the run): limits the call may only narrow. See proposals/halo-scopes.md.
scopeClause: 'within' (contextRef | dottedId);

// `|? { (cond) => Call(...), else => Call(...) }`: the first matching arm runs.
branchArm
    : '(' condExpr ')' '=>' callExpr    # condArm
    | 'else' '=>' callExpr              # elseArm
    ;

fanoutItem: callExpr binding? | IDENTIFIER binding?;

// `Agent.method(...)`, `Tool.method(...)`, `System.Print()`, or `OtherPipeline(...)`
callExpr: IDENTIFIER ('.' name)? '(' callArgs? ')';

callArgs: callArg (',' callArg)* ','?;

callArg
    : name ':' callValue    # namedArg
    | callValue             # positionalArg
    ;

callValue
    : literal
    | MODEL_REF
    | contextRef
    | listValue
    | dottedId
    ;

listValue: '[' (callValue (',' callValue)* ','?)? ']';

value: literal | MODEL_REF | dottedId;

literal: STRING | TRIPLE_STRING | NUMBER | DURATION | BOOL | NULL;

expression: literal | contextRef | dottedId;

contextRef: 'context' ('.' pathPart)*;

// ── Gate conditions ──
condExpr: orExpr;

orExpr: andExpr ('||' andExpr)*;

andExpr: notExpr ('&&' notExpr)*;

notExpr
    : '!' notExpr          # negation
    | comparison           # comparisonExpr
    ;

comparison: operand (compOp operand)?;

compOp: '==' | '!=' | '>=' | '<=' | '>' | '<';

operand
    : '(' orExpr ')'       # parenOperand
    | literal              # literalOperand
    | contextRef           # contextOperand
    | dottedId             # refOperand
    ;

// ============================================================
// Lexer rules (order matters for equal-length matches)
// ============================================================

WS: [ \t]+ -> skip;
NL: ('\r'? '\n')+ -> skip;
LINE_COMMENT: '//' ~[\r\n]* -> skip;
BLOCK_COMMENT: '/*' .*? '*/' -> skip;

// Pipe operators
LOOP: '|<>';
FANOUT: '|*';
INTERRUPT: '|!';
GATE: '|?';
LISTEN: '~>';
PIPE: '|>';
// Anything else that starts with `|` (`|<`, `|-`, `|map`, a bare `|`): a token of its own, so the error
// can name the operator instead of dropping the rest of the pipeline. Never valid in the grammar.
BAD_OP: '|' ~[|\r\n \t]? ;

BOOL: 'true' | 'false';
NULL: 'null';

DURATION: [0-9]+ ('ms' | [smhd]);

NUMBER: '-'? [0-9]+ ('.' [0-9]+)?;

// Model identifiers contain '-' or '/' (e.g. gemini-3-1-pro, openai/gpt-4o-mini,
// together/meta-llama/Llama-3.1-8B-Instruct). Plain dotted names never match.
MODEL_REF: [a-zA-Z_] [a-zA-Z0-9_.]* ([-/] [a-zA-Z0-9_.]+)+;

IDENTIFIER: [a-zA-Z_] [a-zA-Z0-9_]*;

TRIPLE_STRING: '"""' .*? '"""';

STRING
    : '"' (~["\\\r\n] | '\\' .)* '"'
    | '\'' (~['\\\r\n] | '\\' .)* '\''
    ;
