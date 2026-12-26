/**
 * Analizador y generador XML seguro en TypeScript puro para intercambio MSPDI.
 * Sin dependencias externas, con límites estrictos y rechazo explícito de DTD,
 * entidades externas, XSLT y contenido activo o mal formado.
 */

export const MAX_MSPDI_BYTES = 8 * 1024 * 1024;
export const MAX_XML_DEPTH = 64;
export const MAX_XML_ELEMENTS = 350_000;
export const MAX_XML_ATTRS = 64;
export const MAX_XML_TEXT = 256_000;
export const DEFAULT_XML_BUDGET_MS = 6_000;

export interface MspdiXmlNode {
  name: string;
  localName: string;
  namespaceUri?: string;
  attrs: Record<string, string>;
  children: MspdiXmlNode[];
  text: string;
}

export interface SafeXmlOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxElements?: number;
  maxAttrs?: number;
  maxTextLength?: number;
  budgetMs?: number;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function isAllowedXmlCodePoint(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;\s<>&]{1,32});|&/g, (full, entity?: string) => {
    if (!entity) {
      throw new Error('XML rechazado: carácter "&" sin escapar o entidad incompleta.');
    }
    if (Object.hasOwn(NAMED_ENTITIES, entity)) {
      return NAMED_ENTITIES[entity]!;
    }
    if (entity.startsWith('#')) {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const digits = hex ? entity.slice(2) : entity.slice(1);
      if (!digits || !(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        throw new Error(`XML rechazado: referencia numérica inválida "${full}".`);
      }
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (!Number.isSafeInteger(code) || !isAllowedXmlCodePoint(code)) {
        throw new Error(`XML rechazado: carácter XML no permitido "${full}".`);
      }
      return String.fromCodePoint(code);
    }
    throw new Error(`XML rechazado: no se admiten entidades personalizadas o externas ("${full}").`);
  });
}

function validateRawXmlCharacters(text: string): void {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++;
        continue;
      }
      throw new Error('XML rechazado: secuencia UTF-16 inválida.');
    }
    if (!isAllowedXmlCodePoint(code)) {
      throw new Error(`XML rechazado: carácter de control no permitido (U+${code.toString(16).toUpperCase()}).`);
    }
  }
}

function isNcNameStartChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    code === 0x5f ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0xc0 && code <= 0xd6) ||
    (code >= 0xd8 && code <= 0xf6) ||
    (code >= 0xf8 && code <= 0x2ff) ||
    (code >= 0x370 && code <= 0x37d) ||
    (code >= 0x37f && code <= 0x1fff) ||
    (code >= 0x200c && code <= 0x200d) ||
    (code >= 0x2070 && code <= 0x218f) ||
    (code >= 0x2c00 && code <= 0x2fef) ||
    (code >= 0x3001 && code <= 0xd7ff) ||
    (code >= 0xf900 && code <= 0xfdcf) ||
    (code >= 0xfdf0 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0xeffff)
  );
}

function isNcNameChar(code: number): boolean {
  return (
    isNcNameStartChar(code) ||
    code === 0x2d || // '-'
    code === 0x2e || // '.'
    (code >= 0x30 && code <= 0x39) ||
    code === 0xb7 ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x203f && code <= 0x2040)
  );
}

function isValidNcName(raw: string): boolean {
  if (!raw) return false;
  const first = raw.codePointAt(0)!;
  if (!isNcNameStartChar(first)) return false;
  let i = first > 0xffff ? 2 : 1;
  while (i < raw.length) {
    const code = raw.codePointAt(i)!;
    if (!isNcNameChar(code)) return false;
    i += code > 0xffff ? 2 : 1;
  }
  return true;
}

function splitQName(qname: string): { prefix: string | null; localName: string } {
  const firstColon = qname.indexOf(':');
  if (firstColon < 0) {
    if (!isValidNcName(qname)) {
      throw new Error(`XML rechazado: nombre XML inválido "${qname}".`);
    }
    return { prefix: null, localName: qname };
  }
  const secondColon = qname.indexOf(':', firstColon + 1);
  if (secondColon >= 0) {
    throw new Error(`XML rechazado: QName inválido con múltiples ":" ("${qname}").`);
  }
  const prefix = qname.slice(0, firstColon);
  const localName = qname.slice(firstColon + 1);
  if (!isValidNcName(prefix) || !isValidNcName(localName)) {
    throw new Error(`XML rechazado: nombre cualificado XML inválido "${qname}".`);
  }
  return { prefix, localName };
}

function isRawNameChar(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  return ch === ':' || isNcNameChar(c);
}

const XML_NS_URI = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS_URI = 'http://www.w3.org/2000/xmlns/';

function skipWs(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) pos++;
    else break;
  }
  return pos;
}

function assertCleanProcessingInstruction(target: string, body: string): void {
  const lowerTarget = target.toLowerCase();
  if (lowerTarget === 'xml') return;
  if (lowerTarget === 'xml-stylesheet' || lowerTarget.includes('xslt')) {
    throw new Error('XML rechazado: no se admiten hojas de estilo XSLT ni instrucciones de transformación.');
  }
  if (/(?:vba|script|activex|macro|href\s*=)/i.test(body)) {
    throw new Error(`XML rechazado: instrucción de procesamiento activa no permitida ("<?${target}").`);
  }
}

export function isMspdiXml(text: string): boolean {
  const clean = text.replace(/^\uFEFF/, '').trimStart();
  if (!clean.startsWith('<')) return false;
  if (/^<!DOCTYPE\b/i.test(clean) && /<Project\b/i.test(clean)) return true;
  if (/xmlns\s*=\s*["']http:\/\/schemas\.microsoft\.com\/project["']/i.test(clean.slice(0, 4096))) {
    return /<Project\b/i.test(clean.slice(0, 4096));
  }
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<Project\b/i.test(clean.slice(0, 4096))) {
    return /<(?:Tasks|Calendars|StartDate|MinutesPerDay|SaveVersion)\b/i.test(clean.slice(0, 16_384));
  }
  return false;
}

export function looksLikeXml(text: string): boolean {
  const clean = text.replace(/^\uFEFF/, '').trimStart();
  return clean.startsWith('<?xml') || clean.startsWith('<!DOCTYPE') || clean.startsWith('<Project');
}

export function parseSafeXml(input: string, options: SafeXmlOptions = {}): MspdiXmlNode {
  const maxBytes = options.maxBytes ?? MAX_MSPDI_BYTES;
  const maxDepth = options.maxDepth ?? MAX_XML_DEPTH;
  const maxElements = options.maxElements ?? MAX_XML_ELEMENTS;
  const maxAttrs = options.maxAttrs ?? MAX_XML_ATTRS;
  const maxTextLength = options.maxTextLength ?? MAX_XML_TEXT;
  const budgetMs = options.budgetMs ?? DEFAULT_XML_BUDGET_MS;

  const byteLen = new TextEncoder().encode(input).length;
  if (byteLen > maxBytes) {
    throw new Error(`XML rechazado: supera el límite de tamaño (${Math.round(maxBytes / (1024 * 1024))} MiB).`);
  }
  const source = input.startsWith('\uFEFF') ? input.slice(1) : input;
  if (!source.trim()) {
    throw new Error('XML rechazado: el archivo está vacío.');
  }
  validateRawXmlCharacters(source);

  const startedAt = Date.now();
  let ops = 0;
  const checkBudget = () => {
    if ((++ops & 2047) === 0 && Date.now() - startedAt > budgetMs) {
      throw new Error('XML rechazado: tiempo de análisis agotado.');
    }
  };

  let pos = 0;
  const len = source.length;
  const stack: MspdiXmlNode[] = [];
  const nsStack: Array<Map<string, string>> = [new Map([['', ''], ['xml', XML_NS_URI]])];
  let root: MspdiXmlNode | null = null;
  let elementCount = 0;
  let sawXmlProlog = false;

  const readName = (): string => {
    const startCp = source.codePointAt(pos);
    if (pos >= len || startCp === undefined || !isNcNameStartChar(startCp)) {
      throw new Error('XML mal formado: se esperaba un nombre de etiqueta o atributo válido.');
    }
    const start = pos;
    pos += startCp > 0xffff ? 2 : 1;
    while (pos < len) {
      const cp = source.codePointAt(pos)!;
      const ch = String.fromCodePoint(cp);
      if (!isRawNameChar(ch)) break;
      pos += cp > 0xffff ? 2 : 1;
    }
    return source.slice(start, pos);
  };

  while (pos < len) {
    checkBudget();
    const lt = source.indexOf('<', pos);
    if (lt < 0) {
      const tail = source.slice(pos);
      if (tail.trim()) {
        throw new Error('XML mal formado: texto fuera del elemento raíz.');
      }
      break;
    }

    if (lt > pos) {
      const rawText = source.slice(pos, lt);
      if (stack.length === 0) {
        if (rawText.trim()) {
          throw new Error('XML mal formado: contenido textual fuera del elemento raíz.');
        }
      } else {
        const decoded = decodeXmlEntities(rawText);
        const top = stack[stack.length - 1]!;
        if (top.text.length + decoded.length > maxTextLength) {
          throw new Error(`XML rechazado: contenido de texto demasiado largo en <${top.name}>.`);
        }
        top.text += decoded;
      }
      pos = lt;
    }

    if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4);
      if (end < 0) throw new Error('XML mal formado: comentario sin cerrar.');
      if (source.slice(pos + 4, end).includes('--')) {
        throw new Error('XML mal formado: "--" no permitido dentro de un comentario.');
      }
      pos = end + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) {
        throw new Error('XML mal formado: bloque CDATA fuera del elemento raíz.');
      }
      const end = source.indexOf(']]>', pos + 9);
      if (end < 0) throw new Error('XML mal formado: bloque CDATA sin cerrar.');
      const cdata = source.slice(pos + 9, end);
      const top = stack[stack.length - 1]!;
      if (top.text.length + cdata.length > maxTextLength) {
        throw new Error(`XML rechazado: contenido CDATA demasiado largo en <${top.name}>.`);
      }
      top.text += cdata;
      pos = end + 3;
      continue;
    }

    if (source.startsWith('<!DOCTYPE', pos) || source.startsWith('<!ENTITY', pos) ||
        source.startsWith('<!ELEMENT', pos) || source.startsWith('<!ATTLIST', pos) ||
        source.startsWith('<!NOTATION', pos)) {
      throw new Error('XML rechazado por seguridad: no se admiten declaraciones DTD ni entidades (DOCTYPE/ENTITY).');
    }

    if (source.startsWith('<?', pos)) {
      const end = source.indexOf('?>', pos + 2);
      if (end < 0) throw new Error('XML mal formado: instrucción de procesamiento sin cerrar.');
      const rawPi = source.slice(pos + 2, end);
      const match = /^([^\s]+)\s*([\s\S]*)$/.exec(rawPi);
      if (!match) throw new Error('XML mal formado: instrucción de procesamiento vacía.');
      const target = match[1]!;
      const body = match[2] ?? '';
      if (target.toLowerCase() === 'xml') {
        if (target !== 'xml' || pos !== 0 || sawXmlProlog || root) {
          throw new Error('XML mal formado: declaración <?xml?> fuera del inicio del documento.');
        }
        sawXmlProlog = true;
      } else {
        if (!isValidNcName(target)) {
          throw new Error(`XML rechazado: objetivo de instrucción inválido ("${target}").`);
        }
        assertCleanProcessingInstruction(target, body);
      }
      pos = end + 2;
      continue;
    }

    if (source.startsWith('</', pos)) {
      pos += 2;
      const closeName = readName();
      splitQName(closeName);
      pos = skipWs(source, pos);
      if (source[pos] !== '>') {
        throw new Error(`XML mal formado: cierre inválido para </${closeName}>.`);
      }
      pos++;
      const top = stack.pop();
      nsStack.pop();
      if (!top || top.name !== closeName) {
        throw new Error(`XML mal formado: etiqueta de cierre </${closeName}> sin apertura coincidente.`);
      }
      continue;
    }

    // Opening tag
    pos++;
    const tagName = readName();
    const parsedTag = splitQName(tagName);
    if (stack.length >= maxDepth) {
      throw new Error(`XML rechazado: profundidad máxima superada (${maxDepth} niveles).`);
    }
    if (++elementCount > maxElements) {
      throw new Error(`XML rechazado: límite máximo de elementos superado (${maxElements}).`);
    }

    const attrs: Record<string, string> = {};
    let attrCount = 0;
    let selfClosing = false;
    while (pos < len) {
      const wsStart = pos;
      pos = skipWs(source, pos);
      if (source.startsWith('/>', pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (source[pos] === '>') {
        pos++;
        break;
      }
      if (pos === wsStart && attrCount > 0) {
        throw new Error(`XML mal formado: falta espacio entre atributos en <${tagName}>.`);
      }
      const attrName = readName();
      splitQName(attrName);
      pos = skipWs(source, pos);
      if (source[pos] !== '=') {
        throw new Error(`XML mal formado: atributo "${attrName}" sin signo "=" en <${tagName}>.`);
      }
      pos = skipWs(source, pos + 1);
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`XML mal formado: valor de atributo "${attrName}" sin comillas.`);
      }
      pos++;
      const endQuote = source.indexOf(quote, pos);
      if (endQuote < 0) {
        throw new Error(`XML mal formado: atributo "${attrName}" sin comillas de cierre.`);
      }
      const rawVal = source.slice(pos, endQuote);
      if (rawVal.includes('<')) {
        throw new Error(`XML mal formado: carácter "<" no permitido en atributo "${attrName}".`);
      }
      if (Object.hasOwn(attrs, attrName)) {
        throw new Error(`XML mal formado: atributo duplicado "${attrName}" en <${tagName}>.`);
      }
      if (++attrCount > maxAttrs) {
        throw new Error(`XML rechazado: demasiados atributos en <${tagName}> (máximo ${maxAttrs}).`);
      }
      attrs[attrName] = decodeXmlEntities(rawVal);
      pos = endQuote + 1;
    }

    const currentScope = new Map(nsStack[nsStack.length - 1]!);
    for (const [attrName, attrVal] of Object.entries(attrs)) {
      if (attrName === 'xmlns') {
        if (attrVal === XML_NS_URI || attrVal === XMLNS_NS_URI || /\s/.test(attrVal)) {
          throw new Error(`XML rechazado: espacio de nombres inválido en xmlns="${attrVal}".`);
        }
        currentScope.set('', attrVal);
      } else if (attrName.startsWith('xmlns:')) {
        const prefix = attrName.slice(6);
        if (prefix === 'xmlns') {
          throw new Error('XML rechazado: el prefijo reservado "xmlns" no puede declararse.');
        }
        if (prefix === 'xml') {
          if (attrVal !== XML_NS_URI) {
            throw new Error(`XML rechazado: el prefijo "xml" solo puede asociarse a ${XML_NS_URI}.`);
          }
          continue;
        }
        if (!attrVal || /\s/.test(attrVal) || attrVal === XML_NS_URI || attrVal === XMLNS_NS_URI) {
          throw new Error(`XML rechazado: espacio de nombres inválido para xmlns:${prefix}="${attrVal}".`);
        }
        currentScope.set(prefix, attrVal);
      }
    }

    if (parsedTag.prefix !== null) {
      if (parsedTag.prefix === 'xmlns' || parsedTag.prefix === 'xml' || !currentScope.has(parsedTag.prefix)) {
        throw new Error(`XML rechazado: prefijo de espacio de nombres no declarado "${parsedTag.prefix}" en <${tagName}>.`);
      }
    }
    const elementNs = parsedTag.prefix !== null
      ? currentScope.get(parsedTag.prefix)!
      : (currentScope.get('') ?? '');

    const expandedAttrKeys = new Set<string>();
    for (const attrName of Object.keys(attrs)) {
      if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) continue;
      const q = splitQName(attrName);
      if (q.prefix !== null) {
        if (q.prefix === 'xmlns' || !currentScope.has(q.prefix)) {
          throw new Error(`XML rechazado: prefijo de atributo no declarado "${q.prefix}" en "${attrName}".`);
        }
      }
      const attrNs = q.prefix !== null ? currentScope.get(q.prefix)! : '';
      const expanded = `${attrNs}\0${q.localName}`;
      if (expandedAttrKeys.has(expanded)) {
        throw new Error(`XML rechazado: atributo duplicado en el mismo espacio de nombres ("${attrName}") en <${tagName}>.`);
      }
      expandedAttrKeys.add(expanded);
    }

    const node: MspdiXmlNode = {
      name: tagName,
      localName: parsedTag.localName,
      namespaceUri: elementNs || undefined,
      attrs,
      children: [],
      text: '',
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else {
      if (root) {
        throw new Error('XML mal formado: múltiples elementos raíz.');
      }
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
      nsStack.push(currentScope);
    }
  }

  if (stack.length > 0) {
    throw new Error(`XML mal formado: etiqueta <${stack[stack.length - 1]!.name}> sin cerrar.`);
  }
  if (!root) {
    throw new Error('XML mal formado: falta el elemento raíz.');
  }
  return root;
}

export function child(node: MspdiXmlNode | undefined, localName: string): MspdiXmlNode | undefined {
  return node?.children.find((item) => item.localName === localName);
}

export function children(node: MspdiXmlNode | undefined, localName?: string): MspdiXmlNode[] {
  if (!node) return [];
  return localName ? node.children.filter((item) => item.localName === localName) : node.children;
}

export function childText(node: MspdiXmlNode | undefined, localName: string): string {
  return child(node, localName)?.text.trim() ?? '';
}

/**
 * Removes characters forbidden by XML 1.0 (illegal control chars, U+FFFE/U+FFFF,
 * and lone UTF-16 surrogates) while preserving valid tabs/newlines and Unicode pairs.
 */
export function stripInvalidXmlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (isAllowedXmlCodePoint(code)) out += value[i]!;
  }
  return out;
}

export function xmlEscape(value: string | number | boolean): string {
  return stripInvalidXmlChars(String(value))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
