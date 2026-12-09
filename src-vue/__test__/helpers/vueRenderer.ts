import { createRenderer } from 'vue';

interface TestNode {
  type: string;
  text: string;
  props: Record<string, unknown>;
  parent: TestNode | null;
  children: TestNode[];
}

// Keep real parent and anchor relationships so Vue fragments can update and unmount.
export function createVueTestRenderer() {
  const root = createNode('root');
  const renderer = createRenderer<TestNode, TestNode>({
    createElement: type => createNode(type),
    createText: text => createNode('text', text),
    createComment: text => createNode('comment', text),
    setElementText(node, text) {
      for (const child of node.children) child.parent = null;
      node.children = [];
      node.text = text;
    },
    setText: (node, text) => (node.text = text),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);

      const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
      parent.children.splice(index, 0, node);
      node.parent = parent;
    },
    remove(node) {
      if (!node.parent) return;
      node.parent.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = null;
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null;

      const siblings = node.parent.children;
      return siblings[siblings.indexOf(node) + 1] ?? null;
    },
    patchProp(node, key, _previous, value) {
      node.props[key] = value;
    },
  });

  return { root, renderer };
}

export function renderedText(node: TestNode): string {
  if (node.type === 'comment') return '';
  return node.text + node.children.map(renderedText).join('');
}

export function findByTestId(node: TestNode, testId: string): TestNode | undefined {
  if (node.props['data-testid'] === testId) return node;

  for (const child of node.children) {
    const match = findByTestId(child, testId);
    if (match) return match;
  }
}

function createNode(type: string, text = ''): TestNode {
  return { type, text, props: {}, parent: null, children: [] };
}
