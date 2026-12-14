// Keep the project chooser and review dialogs above the progress surface.
export function logicProgress() {
  const dialog = document.createElement('dialog');
  dialog.className = 'logic-progress';
  dialog.setAttribute('aria-label', 'Importing Logic project');
  dialog.oncancel = event => event.preventDefault();
  const heading = document.createElement('small');
  heading.textContent = 'MONOLITH  /  LOGIC IMPORT';
  const stage = document.createElement('h2');
  stage.setAttribute('role', 'status');
  const bar = document.createElement('progress');
  const detail = document.createElement('p');
  dialog.append(heading, stage, bar, detail);
  document.body.append(dialog);
  return {
    update(label: string, description = '', completed?: number, total?: number) {
      stage.textContent = label;
      detail.textContent = description;
      bar.setAttribute('aria-label', label);
      if (total && completed !== undefined) {
        bar.max = total;
        bar.value = completed;
      } else {
        bar.removeAttribute('value');
      }
      if (!dialog.open) dialog.showModal();
    },
    hide: () => dialog.close(),
    dispose: () => dialog.remove(),
  };
}
