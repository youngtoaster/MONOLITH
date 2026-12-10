// A native HTML modal keeps keyboard focus inside the project list, including
// when a project was opened from Explorer before the studio finished starting.
export function chooseLogicProject(paths: string[], title = 'Choose a Logic project', labels?: string[], icons?: string[]): Promise<string | null> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'command-search';
    dialog.setAttribute('aria-label', title);
    const heading = document.createElement('h2');
    heading.className = 'p-4 font-semibold';
    heading.textContent = title;
    dialog.append(heading);
    const list = document.createElement('div');
    list.className = 'max-h-[55vh] overflow-y-auto';
    dialog.append(list);
    const finish = (path: string | null) => {
      dialog.close();
      dialog.remove();
      resolve(path);
    };
    for (const [i, path] of paths.entries()) {
      const button = document.createElement('button');
      button.className = 'flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-white/10 focus-visible:bg-white/10';
      button.textContent = labels?.[i] || path.split(/[\\/]/).pop() || path;
      const icon = icons?.[i];
      if (icon) {
        const image = document.createElement('img');
        image.src = icon;
        image.alt = '';
        image.className = 'size-5 shrink-0 object-cover object-left';
        button.prepend(image);
      }
      button.title = path;
      button.onclick = () => finish(path);
      list.append(button);
    }
    const cancel = document.createElement('button');
    cancel.className = 'm-3 px-2 py-1';
    cancel.textContent = 'Cancel';
    cancel.onclick = () => finish(null);
    dialog.append(cancel);
    dialog.oncancel = event => { event.preventDefault(); finish(null); };
    document.body.append(dialog);
    dialog.showModal();
  });
}
