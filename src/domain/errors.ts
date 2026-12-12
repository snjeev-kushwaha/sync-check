export class PortalVersionConflict extends Error {
  constructor(field: string, actualVersion: string) {
    super(`Version conflict for field ${field}; actual version ${actualVersion}`);
    this.name = "PortalVersionConflict";
  }
}
