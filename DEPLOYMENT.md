# ARS Live - Deployment Guide

**Kisi bhi system pe setup karna ho to pehle `SETUP.md` padho** — wo generic
guide hai (koi bhi Linux/VPS/Docker). Ye file uska reference hai: env names,
Docker, PM2, Nginx, backup aur troubleshooting.

## Pre-Deployment Checklist

- [ ] FFmpeg installed on server
- [ ] Node.js 20 installed (pinned: see `.nvmrc` / `package.json` `engines` — Node 20 ONLY)
- [ ] Sufficient disk space for videos
- [ ] Adequate upload bandwidth (3-5 Mbps per stream)
- [ ] SSL certificate configured (for HTTPS)

## Quick Deployment

### 1. Clone and Setup

```bash
git clone https://github.com/Kaka23452/ARS-Live.git
cd ARS-Live
npm run setup
```

### 2. Configure Environment

```bash
cp .env.example .env.local
```

Generate a secure password hash:
```bash
npm run generate-password
```

Edit `.env.local`:
```env
SESSION_SECRET=<generate-with-openssl-rand-base64-32>
AUTH_USERNAME=your-username
AUTH_PASSWORD=<bcrypt-hash-from-generate-password>
```

(`AUTH_USERNAME` / `AUTH_PASSWORD` are the names the code reads —
`lib/config.ts`. The old `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` names
do not work and the server will refuse to start.)

### 3. Build and Start

```bash
npm run build
# Copy .next/static + public into .next/standalone (required — otherwise
# pages render unstyled):
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
# Run the STANDALONE server (never `npm start` / `next start` — not
# supported for this app):
set -a; . ./.env.local; set +a
node .next/standalone/server.js
```

## Docker Deployment

### Quick Start
```bash
docker-compose -f docker-compose.production.yml up -d
```

### With Custom Environment
```bash
# Create .env file with your settings
docker-compose -f docker-compose.production.yml --env-file .env up -d
```

## Production with PM2

### Install PM2
```bash
npm install -g pm2
```

### Create ecosystem file
```javascript
// ecosystem.config.js
module.exports = {
  apps: [{
    name: 'ars-live',
    // Standalone server directly (never `npm start` / `next start`):
    script: '.next/standalone/server.js',
    env: {
      NODE_ENV: 'production',
      PORT: 3000
      // AUTH_USERNAME / AUTH_PASSWORD / SESSION_SECRET must also be set
      // here or in the shell env — the server refuses to start without them.
    },
    max_memory_restart: '1G',
    error_file: './logs/err.log',
    out_file: './logs/out.log',
    log_file: './logs/combined.log',
    time: true
  }]
}
```

### Start with PM2
```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

## Nginx Configuration

```nginx
server {
    listen 80;
    server_name yourdomain.com;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name yourdomain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    client_max_body_size 2G;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }
}
```

## Post-Deployment

### 1. Test Health Endpoint
```bash
curl http://localhost:3000/api/health
```

### 2. Create First Stream
1. Login at https://yourdomain.com/auth/login
2. Upload a video
3. Create a stream
4. Start streaming!

### 3. Monitor Logs
```bash
# PM2
pm2 logs ars-live

# Docker
docker-compose -f docker-compose.production.yml logs -f

# System logs
tail -f logs/combined.log
```

## Backup Strategy

### Database Backup
```bash
# Backup a LIVE SQLite DB with .backup — never plain `cp` a running DB,
# it can copy a corrupt half-written file. Needs the sqlite3 CLI installed.
sqlite3 data/streams.db ".backup data/streams.db.backup"

# Restore (server stopped first)
cp data/streams.db.backup data/streams.db
```

### Video Backup
```bash
# Backup uploads
tar -czf uploads-backup.tar.gz uploads/

# Restore
tar -xzf uploads-backup.tar.gz
```

## Troubleshooting

### Stream Won't Start
- Check FFmpeg is installed: `ffmpeg -version`
- Verify RTMP URL is correct
- Check system resources: `top` or `htop`
- Review logs for errors

### Upload Fails
- Check disk space: `df -h`
- Verify upload directory permissions: `ls -la uploads/`
- Check Nginx client_max_body_size

### High CPU Usage
- Limit concurrent streams
- Use lower quality settings
- Check for runaway FFmpeg processes: `ps aux | grep ffmpeg`

## Security Hardening

1. **Change default credentials immediately**
2. **Use strong SESSION_SECRET** (32+ characters)
3. **Enable firewall** (allow only 80, 443, SSH)
4. **Regular updates**: `npm audit fix`
5. **Monitor access logs**
6. **Set up fail2ban for brute force protection**

## Performance Tuning

### System Limits
```bash
# /etc/security/limits.conf
* soft nofile 65535
* hard nofile 65535
```

### Sysctl Optimizations
```bash
# /etc/sysctl.conf
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.ipv4.tcp_rmem = 4096 87380 134217728
net.ipv4.tcp_wmem = 4096 65536 134217728
```

### Node.js Optimizations
```bash
# Increase memory limit
NODE_OPTIONS="--max-old-space-size=4096" node .next/standalone/server.js
```

## Monitoring

### Set up monitoring with:
- **Uptime monitoring**: UptimeRobot, Pingdom
- **Resource monitoring**: Netdata, Grafana
- **Log aggregation**: ELK Stack, Papertrail
- **Error tracking**: Sentry

## Support

For issues or questions:
- Check logs first
- Review troubleshooting section
- Create GitHub issue with details