/** Repository metadata is not resource payload; exact segments keep .gitignore and .github intact. */
export function isGitMetadataPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]/).includes(".git");
}
