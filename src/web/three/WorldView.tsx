import { useStore } from '../state/store';
import { ActionBar } from '../components/Chat';
import { Hud } from '../components/Hud';
import { Hotbar } from '../components/Inventory';
import { StatusBars } from '../components/StatusBars';
import { World3D } from './World3D';

export default function WorldView() {
  const selected = useStore((s) => s.selected);
  return <>
    <World3D />
    <div className="crosshair" />
    <Hud />
    {selected && <><StatusBars /><Hotbar /><ActionBar /></>}
  </>;
}
