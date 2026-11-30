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

## অ্যাপ ডেটা ব্যাকআপের সীমা

Settings-এর JSON backup-এ public application data, user profiles ও roles থাকে;
Supabase Auth account/password credentials বা Supabase project configuration
থাকে না। Restore করার আগে লক্ষ্য project-এ backup-এ উল্লেখিত Auth user ID-গুলো
থাকতে হবে। এটি সম্পূর্ণ Supabase project backup-এর বিকল্প নয়; project-level
disaster recovery-এর জন্য Supabase-এর নিজস্ব backup/restore ব্যবস্থাও প্রস্তুত
রাখুন এবং নিয়মিত restore drill চালান।

### Restore drill checklist

- প্রতিটি শোরুম ডিভাইস অনলাইনে এনে Sync পেজে pending অপারেশন সিঙ্ক করুন এবং
  conflict-গুলো যাচাই করে সমাধান করুন। ডিভাইসের IndexedDB-তে থাকা unsynced
  offline অপারেশন server-side JSON backup-এ থাকে না।
- JSON backup আলাদা, access-controlled storage-এ রাখুন। Supabase Auth,
  database schema/configuration এবং Storage-এর জন্য Supabase project-level
  backup-ও আলাদাভাবে প্রস্তুত রাখুন।
- disposable staging project-এ বর্তমান migrations প্রয়োগ করুন এবং backup-এ
  থাকা user ID-গুলোর matching Auth accounts provision করুন। তারপর Settings থেকে
  JSON restore করুন। Restore target-এর application tables প্রতিস্থাপন করে;
  তাই drill কখনও production project-এ চালাবেন না।
- restore-এর পর table row counts, user/role ও branch links, stock quantities,
  sales/transactions, finance ledger এবং audit history যাচাই করুন; staging-এ
  login ও গুরুত্বপূর্ণ workflows পরীক্ষা করুন। নতুন sale ও purchase তৈরি করে
  invoice/document sequence এবং inventory movement sequence আগের মানের চেয়ে
  এগোয় কি না যাচাই করুন। JSON restore drill এবং
  `npm run db:smoke` আলাদা পরীক্ষা—smoke test শুধু database functions/RLS
  যাচাই করে, application backup restore করে না।
