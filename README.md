# Welcome to your Lovable project

This project was built with [Lovable](https://lovable.dev).

## Build with Lovable

Open your project in the [Lovable editor](https://lovable.dev) and keep building.

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: connect the project to GitHub and every change made in Lovable is committed straight to your repository.
- **Full ownership**: this code is yours. Push to your repository and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```

## Built with

- TanStack Start
- TypeScript
- React
- Tailwind CSS

## Deploy to Vercel

This is a TanStack Start project; `nitro` (already a devDependency) detects
Vercel at build time and produces the Vercel Build Output API in
`.vercel/output`, which Vercel deploys automatically — no output-directory
setting is needed.

1. Push this repository to GitHub and import it in Vercel (**New Project**).
   `vercel.json` pins the install/build commands (`bun install`,
   `bun run build`), and Node.js 22 is selected automatically via
   `engines.node`.
2. Add the server runtime variables in **Vercel → Project Settings →
   Environment Variables** (see `.env.example`):

   | Variable                                | Required | Used by                                                   |
   | --------------------------------------- | -------- | --------------------------------------------------------- |
   | `SUPABASE_URL`                          | Yes      | Reminder worker project guard                             |
   | `SUPABASE_PUBLISHABLE_KEY`              | No       | Not read from the environment by the current app          |
   | `SUPABASE_SERVICE_ROLE_KEY`             | Yes      | Scheduled due-reminder worker; privileged database access |
   | `CRON_SECRET`                           | Yes      | Authenticates Vercel Cron requests                        |
   | `TWILIO_*`                              | No       | Required only when sending SMS reminders                  |
   | `TELEGRAM_BOT_TOKEN`                    | No       | Required only when sending Telegram reminders             |
   | `RESEND_API_KEY`, `REMINDER_EMAIL_FROM` | No       | Required only when sending email reminders                |
   | `LOVABLE_API_KEY`                       | No       | AI insights page (Lovable AI Gateway)                     |

   The browser app currently uses the canonical Supabase URL and publishable
   key in `src/integrations/supabase/config.ts`; the `VITE_SUPABASE_*` entries
   in `.env.example` are not read by the app. The publishable key is public;
   never place a service-role key in a `VITE_*` variable.

3. Deploy, then add the new domain to your auth provider's allowed redirect
   URLs (Site URL / Redirect URLs in the backend auth settings) so sign-in
   works from the deployed URL.
4. Verify after the first deploy: a page renders server-side, direct
   navigation to a nested route works (e.g. open `/inventory` directly),
   and sign-in plus a server-function round trip (e.g. record a sale)
   succeed.

Note: the AI insights page needs the Lovable AI Gateway key, which is
provisioned only on Lovable hosting. On Vercel it responds
"AI is not configured" unless a compatible gateway key is provided in
`LOVABLE_API_KEY`.

## ডেটাবেস

ডেটাবেস সরাসরি Supabase Postgres-এ থাকে, তাই `drizzle-kit` এখানে কাজ করে না।
মাইগ্রেশনগুলো `drizzle/migrations/` ফোল্ডারে আছে এবং এগুলো প্রয়োগ করতে হয়
DB_URL সেট করে:

```sh
export DB_URL="postgres://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres"
npm run db:migrate   # সব মাইগ্রেশন ক্রমানুসারে প্রয়োগ করে
npm run db:check     # টেবিল, কলাম, ফাংশন ও RLS যাচাই করে
npm run db:smoke     # এন্ড-টু-এন্ড ডেটাবেস টেস্ট
```

`npm run db:smoke` একটি মাত্র ট্রানজ্যাকশনের ভেতরে সব দৃশ্য চালায় এবং শেষে
সেটি রোলব্যাক করে — লাইভ ডেটা অক্ষত থাকে। টেস্টটি ব্যবহারকারীদের `SET ROLE
authenticated` ও নকল JWT দিয়ে সিমুলেট করে, তাই RLS ও পারমিশন চেক ব্রাউজারের
মতোই কাজ করে। বিকল হলে এটি সমস্যার লাইন নম্বর দেখায়।

## IMEI ওয়ারেন্টি এবং সার্ভিস ইতিহাস

Inventory → Products-এ পণ্যের জন্য ০–১২০ মাসের ওয়ারেন্টি নির্ধারণ করা যায়।
ওয়ারেন্টি বিক্রির Dhaka-local তারিখ থেকে শুরু হয় এবং বিক্রির সময়কার মেয়াদ
প্রতিটি ডিভাইসের জন্য সংরক্ষিত হয়; পরবর্তী পণ্য-নীতি পরিবর্তন পুরোনো বিক্রিকে
বদলায় না। মাইগ্রেশনের আগের বিক্রিতে ওয়ারেন্টি স্বয়ংক্রিয়ভাবে পেছনের তারিখে
যোগ হয় না—সেগুলো “Warranty not recorded” হিসেবে দেখায়।

Service history মেনুতে অনুমতিপ্রাপ্ত IMEI দিয়ে বিক্রি, কাস্টমার ও ওয়ারেন্টি
দেখা যায়; মেরামত বা সক্রিয়-ওয়ারেন্টি দাবি খোলা, অগ্রগতি/সিদ্ধান্ত নথিভুক্ত
করা এবং গ্রাহকের কাছে হস্তান্তর রেকর্ড করা যায়। রেকর্ড ও ইতিহাস শাখাভিত্তিক
RLS-এ সীমিত থাকে; কাজ করার অনুমতি backend RPC-তে যাচাই হয়।

## Purchase order workflow

শাখার জন্য Purchase Orders-এ draft তৈরি ও সম্পাদনা করে submit করা যায়। Branch
Manager অথবা HQ admin অনুমোদন করেন; প্রস্তুতকারী বা জমাদানকারী নিজের অর্ডার
অনুমোদন করতে পারবেন না। অনুমোদিত অর্ডার এক বা একাধিক ধাপে receive করা যায়। প্রতিটি received
IMEI থেকেই inventory, purchase item এবং supplier ledger entry atomically তৈরি
হয়—draft, submit বা approval-এ stock/ledger তৈরি হয় না। অর্ডারের চেয়ে বেশি
quantity বা ভিন্ন unit cost গ্রহণ করতে variance reason দিতে হয়; cancellation-ও
কারণসহ audit হয়। Branch user-দের সরাসরি goods receive বন্ধ; HQ admin-এর জন্য
direct receipt রাখা হয়েছে। এই অনুমতি Settings-এর staff purchasing toggle
দিয়ে নিয়ন্ত্রণ করা যায়।

## কিস্তির due reminder ও follow-up

Customer profile-এ SMS, Telegram বা email-এর একটি preferred channel, customer-এর
explicit consent, Telegram chat ID/email address, এবং consent source রেকর্ড করা
যায়। Consent পরিবর্তনের history branch-scoped থাকে। Customer-এর সম্মতি না থাকলে
বা channel preference প্রত্যাহার করলে pending reminder বাতিল হয়। Automated
reminder শুধু showroom/legacy installment schedule-এ চলে; finance-partner-এর
নিজস্ব collection schedule-এ নয়।

Vercel Cron প্রতিদিন 03:00 UTC-তে (বাংলাদেশ সময় সকাল ৯টা) `/api/due-reminders`
চালায়। Reminder cadence: due date-এর ৩ দিন আগে, due date-এ, এবং ৩/৭/১৪ দিন
overdue হলে। SMS Twilio, Telegram Bot API এবং email Resend ব্যবহার করে। প্রথম
ব্যর্থতার পরে সর্বোচ্চ দুইবার retry হয়; প্রতিটি চেষ্টা, provider status/error
code, এবং final status customer profile-এ দেখা যায়। Provider-এর credentials
Vercel environment variables-এ সেট করুন; `.env.example`-এ নাম ও প্রয়োজনীয়তা
দেওয়া আছে। `CRON_SECRET` সেট করলে Vercel cron request-এ সেটি Bearer token হিসেবে
পাঠায়। Credentials না থাকলে সংশ্লিষ্ট channel-এর delivery স্পষ্টভাবে failed
হয়, কিন্তু অন্য channel বা installment payment প্রভাবিত হয় না।

Vercel ছাড়া deploy করলে দিনে একবার 03:00 UTC-তে
`GET /api/due-reminders`-এ `Authorization: Bearer <CRON_SECRET>` পাঠানোর external
scheduler configure করুন। Customer profile থেকে authorized staff কিস্তির
collection follow-up, contact channel, outcome ও note-ও নথিভুক্ত করতে পারেন;
এসব record শাখাভিত্তিক permission-এ সীমিত এবং audit log-এ লেখা হয়।

## Scheduled off-site backup and recovery

Settings-এর JSON backup এখনো **শুধু application data snapshot**: এটি admin-initiated,
এবং Supabase Auth, Storage files, project settings বা device-local IndexedDB queue
ব্যাকআপ করে না। Automated disaster-recovery workflow আলাদা।

`.github/workflows/scheduled-backup.yml` প্রতিদিন 03:00 UTC-তে (বাংলাদেশ সময় সকাল
৯টা) public database schema/data, Auth `users` ও `identities`, Auth user metadata,
Storage bucket settings ও প্রতিটি Storage object, এবং migration/configuration
recovery context সংগ্রহ করে। Archive প্রথমে `age` দিয়ে client-side encrypt হয়,
তারপর private AWS S3 bucket-এ KMS encryption-সহ পাঠানো হয়। Workflow bucket-এর
public-access block, versioning, KMS encryption এবং ৯০ দিনের lifecycle retention
সক্রিয় আছে কি না যাচাই করে। GitHub Actions run failure দেখায়; ঐচ্ছিক
`BACKUP_ALERT_WEBHOOK_URL` অতিরিক্ত alert পাঠায়। `backup/s3-lifecycle.json`-এ
retention policy আছে।
Storage backup-এ বর্তমান object bytes, bucket policy settings, owner IDs ও object
metadata থাকে; Storage-এর পুরোনো archived versions/delete markers আলাদা করে
সংরক্ষিত হয় না।

`.github/workflows/backup-restore-drill.yml` প্রতি রবিবার 04:00 UTC-তে সর্বশেষ
archive আলাদা staging Supabase project-এ restore করে, Storage files ফেরত দেয়,
`db:check` এবং rollback-only `db:smoke` চালায়। Manual `workflow_dispatch`-ও
আছে। এটি staging-এর Auth users truncate, public schema replace এবং Storage
buckets/objects clear করে—সুতরাং staging project-টি শুধু restore drill-এর জন্য
আলাদা রাখুন। Workflow-এর project-ref guard production target প্রত্যাখ্যান করে।

প্রথমবার চালুর আগে GitHub repository variables সেট করুন:

- `BACKUP_ENABLED=true`, `RESTORE_DRILL_ENABLED=true` (সব credentials যাচাই
  এবং প্রথম manual run সফল হওয়ার পর)
- `PRODUCTION_PROJECT_REF`, `STAGING_PROJECT_REF`, `STAGING_SUPABASE_URL`
- `BACKUP_AWS_REGION`, `BACKUP_S3_BUCKET`, `BACKUP_KMS_KEY_ARN`

GitHub Actions secrets সেট করুন:

- `BACKUP_DB_URL`, `BACKUP_SERVICE_ROLE_KEY`
- `BACKUP_AWS_ROLE_ARN`, `RESTORE_AWS_ROLE_ARN` — GitHub OIDC trust-সহ আলাদা
  least-privilege AWS roles; long-lived AWS access key ব্যবহার করবেন না
- `BACKUP_AGE_RECIPIENT`, `BACKUP_AGE_IDENTITY` — `age-keygen` দিয়ে key বানিয়ে
  private identity repository-এর বাইরে password manager-এও সংরক্ষণ করুন
- `STAGING_DB_URL`, `STAGING_SERVICE_ROLE_KEY`
- ঐচ্ছিক `BACKUP_ALERT_WEBHOOK_URL`

Backup role শুধু নিজের prefix-এ object লিখবে; restore role শুধু object পড়বে।
AWS bucket Supabase project/account থেকে আলাদা account-এ রাখুন, public access
সম্পূর্ণ বন্ধ করুন, versioning ও default SSE-KMS চালু করুন, এবং
`backup/s3-lifecycle.json` policy-টি একবার
`aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://backup/s3-lifecycle.json`
দিয়ে প্রয়োগ করুন। Workflow configuration ভুল থাকলে backup upload-এর আগেই
ব্যর্থ হবে। `BACKUP_ENABLED` ও `RESTORE_DRILL_ENABLED` চালু না করা পর্যন্ত
scheduled job skip হবে; প্রথমে দুই workflow-ই manual dispatch করে যাচাই করুন।
Writer role-এ ওই bucket-এর read/delete permission দেবেন না; multipart upload-এর
জন্য প্রয়োজনীয় `PutObject`, `AbortMultipartUpload` ও bucket security/lifecycle
read checks দিন। Restore role-এ শুধু prefix-scoped `ListBucket`/`GetObject` এবং
KMS decrypt permission দিন। `age-keygen -o salesnstock-backup.agekey` দিয়ে
private key তৈরি করুন; `age-keygen -y salesnstock-backup.agekey`-এর output হবে
`BACKUP_AGE_RECIPIENT`।

Archive-এ app migrations, `supabase/config.toml`, `vercel.json`, `.env.example`,
README ও source commit সংরক্ষিত হয়; কিন্তু Supabase Dashboard-এর Auth provider,
SMTP/redirect settings, Vercel-এর secret values, billing/network controls বা
অন্যান্য vendor-managed project settings export করা যায় না। এগুলোর live values
আলাদা secret manager-এ রাখুন এবং disaster recovery-তে পুনরায় configure করুন।
Auth sessions/refresh tokens-ও backup হয় না; restore-পরবর্তী login পুনরায় করতে
হবে। Auth password hashes encrypted database artifact-এ থাকে—decryption key-কে
database/backup storage থেকে আলাদা করে সীমিত access-এ রাখুন।

### Device-local offline queue

একটি ডিভাইস সম্পূর্ণ offline থাকা অবস্থায় কোনো server-side schedule তার
IndexedDB-তে থাকা pending operation পেতে পারে না। প্রতিটি signed-in user-এর
নিজস্ব queue Sync পেজ থেকে ১২+ অক্ষরের passphrase দিয়ে AES-GCM encrypted file
হিসেবে export/import করা যায়; export-এ অন্য user বা ownerless entry অন্তর্ভুক্ত
হয় না, এবং import একই project/account-এ operation ID ধরে merge করে। Passphrase
হারালে ফাইল উদ্ধার করা যাবে না। Export করা ফাইলটি ডিভাইসের বাইরে, আলাদা নিরাপদ
storage-এ রাখুন; সুযোগ পেলেই device online করে Sync করুন এবং conflict review করুন।

JSON backup, scheduled archive এবং restore drill—তিনটি আলাদা স্তর। Backup সফল
হওয়া restore যাচাইয়ের বিকল্প নয়; GitHub Actions-এ উভয় schedule সক্রিয় এবং
সর্বশেষ restore drill সফল কি না নিয়মিত দেখুন।
