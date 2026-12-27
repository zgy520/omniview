import { Fragment, memo } from 'react';
import { MAX_HIGHLIGHT_CODE_CHARS } from '../../text/utils/codeHighlight';
import {
  resolveFenceLanguage,
  syntaxTokenClass,
  tokenizeSyntaxLine,
} from '../../text/utils/syntaxHighlight';

/** Code with the colors of the text viewer. Unknown languages and long code stay plain. */
export const CodeText = memo(function CodeText({ text, language }: { text: string; language: string }) {
  const known = text.length <= MAX_HIGHLIGHT_CODE_CHARS ? resolveFenceLanguage(language) : null;
  if (!known) return text;
  return text.split('\n').map((line, i) => (
    <Fragment key={i}>
      {i > 0 && '\n'}
      {tokenizeSyntaxLine(line, known).map((token, j) => (
        <span key={j} className={syntaxTokenClass(token.kind) ?? undefined}>
          {token.text}
        </span>
      ))}
    </Fragment>
  ));
});
