/**
 * Creates the storage bucket when it is missing and lets the web app put uploads in it.
 * Safe to run again. Reads S3_* and WEB_BASE_URL.
 */
import { CreateBucketCommand, HeadBucketCommand, PutBucketCorsCommand, S3Client } from '@aws-sdk/client-s3';

const { S3_ENDPOINT, S3_BUCKET, S3_REGION = 'us-east-1', S3_ACCESS_KEY, S3_SECRET_KEY, WEB_BASE_URL } = process.env;
const s3 = new S3Client({
  endpoint: S3_ENDPOINT,
  region: S3_REGION,
  forcePathStyle: true,
  credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
});

try {
  await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
} catch (err) {
  // Anything but "not there" (wrong key, wrong address) has to stop the release.
  if (err?.$metadata?.httpStatusCode !== 404) throw err;
  await s3.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
  console.log(`Created bucket ${S3_BUCKET}`);
}

try {
  await s3.send(
    new PutBucketCorsCommand({
      Bucket: S3_BUCKET,
      CORSConfiguration: {
        CORSRules: [
          { AllowedOrigins: [new URL(WEB_BASE_URL).origin], AllowedMethods: ['PUT', 'GET'], AllowedHeaders: ['*'], MaxAgeSeconds: 3600 },
        ],
      },
    }),
  );
  console.log('Storage is ready.');
} catch (err) {
  // Some providers only take this in their own console.
  console.warn(`The upload rule was not set (${err?.name ?? err}). Allow PUT and GET from ${WEB_BASE_URL} in your storage provider's CORS settings.`);
}
