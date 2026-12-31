export type Access = { accessibility:boolean; screen:boolean };
export type PermissionAction = 'check'|'next'|'accessibility'|'screen';

export function permissionAction(value:unknown):value is PermissionAction {
  return value==='check'||value==='next'||value==='accessibility'||value==='screen';
}

// Only "next" may request a missing permission. Explicit pane links also serve revocation.
export async function permissionStep(action:PermissionAction, mac:{
  read():Access;
  requestScreen():void;
  settings(pane:keyof Access):Promise<void>;
}) {
  let state=mac.read();
  if (action==='next') {
    if (!state.accessibility) {
      await mac.settings('accessibility');
      state=mac.read();
      if (!state.accessibility || state.screen) return state;
    }
    if (!state.screen) {
      mac.requestScreen();
      if (!mac.read().screen) await mac.settings('screen');
    }
  } else if (action==='accessibility'||action==='screen') await mac.settings(action);
  return mac.read();
}
