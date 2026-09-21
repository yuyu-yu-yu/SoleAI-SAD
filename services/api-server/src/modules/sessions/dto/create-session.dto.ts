export class CreateSessionDto {
  assetId: string;
  entrySource?: 'android_app' | 'judge_demo' | 'unknown';
  categoryHint?: 'shoe';
}
