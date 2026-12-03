// TypeScript importing an npm package through Pi's alias table.
import { Type } from '@sinclair/typebox';

interface Box {
  n: number;
}
const box: Box = { n: 0 };

export default function (pi: any): void {
  pi.registerTool({
    name: 'typed',
    description: 'adds n',
    parameters: Type.Object({ n: Type.Number() }),
    async execute(_id: string, params: { n: number }) {
      box.n += params.n;
      return { content: [], details: { n: box.n } };
    },
  });
}
