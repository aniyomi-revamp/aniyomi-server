const INTEGER_DIGITS = 15;

function readDigits(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const char = text[index] as string;
    if (char < '0' || char > '9') break;
    index++;
  }
  return index;
}

export function parseJson64(text: string): unknown {
  let output = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const char = text[index] as string;
    if (inString) {
      output += char;
      if (char === '\\') {
        output += text[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (char === '"') inString = false;
      index++;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      index++;
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const start = index;
      let end = char === '-' ? readDigits(text, index + 1) : readDigits(text, index);
      let integer = true;
      if (text[end] === '.') {
        integer = false;
        end = readDigits(text, end + 1);
      }
      const exponent = text[end];
      if (exponent === 'e' || exponent === 'E') {
        integer = false;
        end++;
        const sign = text[end];
        if (sign === '+' || sign === '-') end++;
        end = readDigits(text, end);
      }
      const token = text.slice(start, end);
      const digits = token.startsWith('-') ? token.length - 1 : token.length;
      output += integer && digits > INTEGER_DIGITS ? `"${token}"` : token;
      index = end;
      continue;
    }
    output += char;
    index++;
  }
  return JSON.parse(output);
}
