'use client';
import { useUi } from '../../lib/ui';

export default function Home() {
  return <h1>{useUi().t.app}</h1>;
}
