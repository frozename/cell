/**
 * Whether one line of an engine's message has `subject` and, somewhere after it, `outcome`. Each
 * line is read once from the first subject on, so the work grows with the length of the text
 * only; one expression with `.*` between the two would search again from every subject.
 */
export function lineHas(message: string, subject: RegExp, outcome: RegExp): boolean {
  return message.split(/[\n\r\u2028\u2029]/u).some((line) => {
    const found = subject.exec(line);
    return found !== null && outcome.test(line.slice(found.index + found[0].length));
  });
}
