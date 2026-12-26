# Deploy checklist: WhoGoHost (cPanel)

Use this when moving the live site to a new version of `main`. For first-time setup, follow [DEPLOY-WHOGOHOST.md](DEPLOY-WHOGOHOST.md).

## Before you start

- [ ] Confirm the site is running and note the current commit.
- [ ] Back up the data folder (`DATA_DIR`) and the `.env` file. Keep the copy off the server.
- [ ] Confirm Node.js is 22.13 or newer in the app's settings (the app needs `node:sqlite`).
- [ ] Have the live keys ready: WhatsApp, PayScrow, Paystack, Resend (email), and Facebook if you want auto-posting. Don't paste them in chat.

## Update the code

- [ ] In cPanel → Git Version Control, pull `main` (it should be at or after `8ffcfe3`).
- [ ] Run `npm install` in the app's Node.js environment.
- [ ] Restart the app in cPanel → Setup Node.js App.

## Environment variables

Check these in the app's settings. Any value you leave blank turns that feature off.

- [ ] `BASE_URL=https://dangaskerealestate.com.ng`
- [ ] `DATA_DIR` points to the data folder.
- [ ] `ADMIN_PHONES` lists the admin's phone number.
- [ ] `SESSION_SECRET` and `CRON_KEY` are set and not the defaults.
- [ ] Email: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`.
- [ ] WhatsApp: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`.
- [ ] Optional: `WHATSAPP_CRM_WEBHOOK` (wacrm's webhook URL). Leave it empty until wacrm is running.
- [ ] Payments: `PAYSCROW_API_KEY`, `PAYSCROW_WEBHOOK_SECRET`, `PAYSTACK_SECRET_KEY`.
- [ ] Optional: `FB_PAGE_ID`, `FB_PAGE_TOKEN` for Facebook auto-posting.

## Check it works

- [ ] Home page loads over HTTPS, and `https://dangaskerealestate.com.ng/api/v1` returns the API description.
- [ ] `https://dangaskerealestate.com.ng/api/v1/listings` returns active listings with no contact details.
- [ ] Sign in as admin. Check the counts match the backup: users, properties, escrows, payments.
- [ ] Settings → Escrow rules: part payments and risk checks are off unless you turn them on.
- [ ] Create a test sign-up with a WhatsApp code and confirm the code arrives.
- [ ] Send a test email from admin.
- [ ] WhatsApp webhook check: `GET /api/whatsapp/webhook` with the verify token returns the challenge.
- [ ] Hourly reminders run (see step 6 in the WhoGoHost guide).

## After the check

- [ ] Delete the data archive and any `.env` copies left in the home folder or on your computer.
- [ ] Rotate the secrets that were pasted in chat (admin password, Resend keys, PayScrow key).
- [ ] Set the platform bank details in Admin → Settings → Payment account.
- [ ] Keep the old VPS stopped. Decommission it only after a few stable weeks on WhoGoHost.

## If something breaks

- Restart the app in cPanel. If it won't start, check the app's error log.
- To roll back, pull the previous commit and restart. Restore the data folder from the backup only if the database was damaged.
