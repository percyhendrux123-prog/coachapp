// A stored file path counts only inside its owner's folder. Mirrors public.path_in_folder().
export function inFolder(path: unknown, folder: string): boolean {
  return typeof path === "string" && !!folder && path.startsWith(folder + "/")
    && !/(^|\/)\.\.?(\/|$)/.test(path) && !/[\\%]/.test(path);
}
