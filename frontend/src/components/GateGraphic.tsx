import type { Bit, CircuitNode, GateShape } from '../api/types';

export function GateGraphic({ node, value }: { node: Pick<CircuitNode, 'shape' | 'gate' | 'label'>; value: Bit }) {
  const shape: GateShape = node.shape ?? 'box';
  const cls = `gate-outline ${value ? 'gate-one' : ''}`;
  const text = node.gate ?? node.label;
  if (shape === 'not') {
    return <><path d="M-30 -22 L22 0 L-30 22 Z" className={cls} /><circle cx="28" r="6" className={`gate-bubble ${value ? 'gate-one' : ''}`} /><text x="-5" y="4" textAnchor="middle" className="gate-label">{text}</text></>;
  }
  if (shape === 'and' || shape === 'nand') {
    // the short stub joins the rounded back of the gate to where the output wire starts
    return <><path d={shape === 'nand' ? 'M14 0 H30' : 'M14 0 H34'} className={cls} style={{ fill: 'none' }} /><path d="M-31 -22 H-8 A22 22 0 0 1 -8 22 H-31 Z" className={cls} />{shape === 'nand' && <circle cx="36" r="6" className={`gate-bubble ${value ? 'gate-one' : ''}`} />}<text x="-8" y="4" textAnchor="middle" className="gate-label">{text}</text></>;
  }
  if (shape === 'or' || shape === 'nor' || shape === 'xor' || shape === 'xnor') {
    const gatePath = 'M-32 -22 C-17 -20 8 -11 32 0 C8 11 -17 20 -32 22 C-21 10 -21 -10 -32 -22 Z';
    return <><path d={gatePath} className={cls} />
      {shape === 'xor' || shape === 'xnor' ? <path d="M-40 -22 C-29 -10 -29 10 -40 22" className={cls} /> : null}
      {shape === 'nor' || shape === 'xnor' ? <circle cx="39" r="6" className={`gate-bubble ${value ? 'gate-one' : ''}`} /> : null}
      <text x="-1" y="4" textAnchor="middle" className="gate-label gate-label-small">{text}</text></>;
  }
  return <><rect x="-34" y="-22" width="68" height="44" rx="2" className={cls} /><text y="4" textAnchor="middle" className="gate-label">{text}</text></>;
}
