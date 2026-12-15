import { doc } from 'prettier';
import html from 'prettier/plugins/html';
import * as tailwind from 'prettier-plugin-tailwindcss';

export const options = tailwind.options;

export const parsers = {
  ...tailwind.parsers,
  vue: { ...tailwind.parsers.vue, astFormat: 'argon-vue' },
};

export const printers = {
  'argon-vue': {
    ...html.printers.html,
    print(path, options, print, args) {
      const result = html.printers.html.print(path, options, print, args);
      if (path.node.type !== 'element' || path.node.attrs.length !== 1) return result;
      if (path.node.sourceSpan.start.line !== path.node.startSourceSpan.end.line) return result;

      const [openingTag, ...content] = result.contents;
      return { ...result, contents: [doc.utils.removeLines(openingTag), ...content] };
    },
  },
};
