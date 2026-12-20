export interface EnterpriseTextOptions {
  readonly env?: Record<string, string | undefined>;
  readonly skipUserConfig?: boolean;
  readonly userConfigPath?: string;
  readonly homeDirectory?: string;
}
