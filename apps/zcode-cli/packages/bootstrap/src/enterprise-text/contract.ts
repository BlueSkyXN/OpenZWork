export interface EnterpriseTextOptions {
  readonly env?: Record<string, string | undefined>;
  readonly skipUserConfig?: boolean;
  readonly homeDirectory?: string;
}
