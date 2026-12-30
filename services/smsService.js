const axios = require('axios');
const SmsLog = require('../models/SmsLog');
const SchoolSmsSettings = require('../models/SchoolSmsSettings');

const ARKESEL_API_URL = 'https://sms.arkesel.com/sms/api';
const { normalizeRecipients, normalizeRecipientsWithStats } = require('../utils/smsPhoneNumbers');

const isSuccessfulProviderResponse = (data) => {
  const code = String(data?.code || data?.status || '').toLowerCase();
  const message = String(data?.message || '').toLowerCase();
  return code === 'ok' || code === '1000' || message.includes('successfully sent');
};

class SmsService {
  async getSchoolSettings(schoolId) {
    let settings = await SchoolSmsSettings.findOne({ school: schoolId });
    if (!settings) {
      settings = await SchoolSmsSettings.create({
        school: schoolId,
        smsEnabled: false,
        senderId: process.env.ARKESEL_SENDER_ID || 'SCHOOL_SMS'
      });
    }
    return settings;
  }

  async checkBalance() {
    try {
      const apiKey = process.env.ARKESEL_API_KEY;
      if (!apiKey) throw new Error('ARKESEL_API_KEY is not defined in .env');
      
      const response = await axios.get(`${ARKESEL_API_URL}?action=check-balance&api_key=${apiKey}&response=json`, { timeout: 8000 });
      return response.data;
    } catch (error) {
      console.error('Arkesel Check Balance Error:', error.response?.data || error.message);
      throw error;
    }
  }

  async getAvailableUnits(allocatedUnits) {
    const allowance = Math.max(0, Math.floor(allocatedUnits || 0));
    if (allowance === 0) return 0;

    try {
      const result = await this.checkBalance();
      const raw = result?.balance ?? result?.data?.balance;
      if (!['number', 'string'].includes(typeof raw) || !/^\d+(?:\.\d+)?$/.test(String(raw).trim())) {
        throw new Error('Invalid provider balance');
      }
      return Math.min(allowance, Math.floor(Number(raw)));
    } catch {
      throw new Error('SMS balance is temporarily unavailable. Please try again.');
    }
  }

  canRetryLog(log) {
    if (log.status !== 'failed') return false;
    if (log.bulkBatchId || log.retryAttemptId) return true;
    // Older logs have no batch identifier. Only replay a known pre-send credit failure.
    return log.messageType !== 'system' && typeof log.apiResponse === 'string' &&
      /^(Insufficient SMS Balance\.|Only \d+ SMS units are currently available)/i.test(log.apiResponse);
  }

  async sendSms({ schoolId, recipients, message, messageType, bypassDuplicateCheck = false, bulkBatchId, retryClaim }) {
    let providerMayHaveAccepted = false;
    try {
      const apiKey = process.env.ARKESEL_API_KEY;
      if (!apiKey) throw new Error('ARKESEL_API_KEY is not configured');

      const settings = await this.getSchoolSettings(schoolId);
      if (!settings.smsEnabled) {
        throw new Error('SMS is disabled for this school');
      }

      if (!recipients || recipients.length === 0) {
        throw new Error('No valid recipients provided');
      }

      const { formattedRecipients, invalidRecipients } = normalizeRecipientsWithStats(recipients);

      if (formattedRecipients.length === 0) {
        throw new Error('No valid phone numbers after formatting');
      }

      let newRecipients = formattedRecipients;
      const invalidPhoneCount = invalidRecipients.length;

      if (invalidPhoneCount > 0) {
        console.warn('Skipping invalid SMS phone numbers:', {
          schoolId,
          invalidPhoneCount
        });
      }

      // Report cards and manual dashboard sends may be resent after corrections/confirmation.
      if (!bypassDuplicateCheck && messageType !== 'reports') {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recentLogs = await SmsLog.find({
          school: schoolId,
          message,
          status: 'sent',
          sentAt: { $gte: twentyFourHoursAgo },
          recipientPhone: { $in: formattedRecipients }
        });

        const recentPhones = new Set(recentLogs.map(log => log.recipientPhone));
        const duplicateRecipients = formattedRecipients.filter(phone => recentPhones.has(phone));
        newRecipients = formattedRecipients.filter(phone => !recentPhones.has(phone));

        if (newRecipients.length === 0) {
          const skippedLogs = duplicateRecipients.map(phone => ({
            school: schoolId,
            recipientPhone: phone,
            message,
            messageType,
            status: 'skipped',
            apiResponse: 'Duplicate SMS skipped. Recipient already received this exact message recently.'
          }));

          if (skippedLogs.length > 0) {
            await SmsLog.insertMany(skippedLogs).catch(console.error);
          }

          return {
            success: true,
            message: 'All recipients already received this exact message recently. Skipping.',
            recipientsCount: 0,
            skippedCount: duplicateRecipients.length,
            invalidPhoneCount
          };
        }
      }

      // SAAS BILLING: Check and deduct internal school balance
      if (settings.smsBalance < newRecipients.length) {
        throw new Error(`Insufficient SMS Balance. You need ${newRecipients.length} units but have ${settings.smsBalance}. Please contact the platform admin to top up.`);
      }

      const availableUnits = await this.getAvailableUnits(settings.smsBalance);
      if (availableUnits < newRecipients.length) {
        throw new Error(`Only ${availableUnits} SMS units are currently available. Please contact the platform administrator.`);
      }

      // For V1 API, recipients need to be a comma-separated string
      const recipientsString = newRecipients.join(',');

      // Send via Arkesel V1 API
      const sender = settings.senderId || process.env.ARKESEL_SENDER_ID || 'SCHOOL';
      const params = new URLSearchParams({
        action: 'send-sms',
        api_key: apiKey,
        to: recipientsString,
        from: sender,
        sms: message
      });
      
      providerMayHaveAccepted = true;
      const response = await axios.get(
        `${ARKESEL_API_URL}?${params.toString()}`
      );

      if (!isSuccessfulProviderResponse(response.data)) {
        providerMayHaveAccepted = !(response.data?.code || response.data?.status);
        const providerMessage = response.data?.message || 'SMS provider rejected the request';
        const providerError = new Error(providerMessage);
        providerError.response = { data: response.data };
        providerError.formattedRecipients = newRecipients;
        throw providerError;
      }

      // Log success
      const logsToCreate = newRecipients.map(phone => ({
        school: schoolId,
        recipientPhone: phone,
        message,
        messageType,
        status: 'sent',
        bulkBatchId,
        apiResponse: response.data
      }));

      if (retryClaim) {
        await SmsLog.updateMany(retryClaim, { $set: { status: 'sent', apiResponse: response.data, sentAt: new Date() } });
      } else if (logsToCreate.length > 0) {
        await SmsLog.insertMany(logsToCreate);
      }

      // Deduct balance
      settings.smsBalance -= newRecipients.length;
      await settings.save();

      return {
        success: true,
        data: response.data,
        recipientsCount: newRecipients.length,
        skippedCount: formattedRecipients.length - newRecipients.length,
        invalidPhoneCount,
        duplicateCheckBypassed: bypassDuplicateCheck
      };

    } catch (error) {
      console.error('SMS Send Error:', error.response?.data || error.message);
      
      // Log failure if we got past basic validation
      const status = (bulkBatchId || retryClaim) && providerMayHaveAccepted ? 'pending' : 'failed';
      if (retryClaim) {
        await SmsLog.updateMany(retryClaim, { $set: { status, apiResponse: error.response?.data || error.message } });
      } else if (schoolId && recipients && message) {
        const failedPhones = error.formattedRecipients || normalizeRecipients(recipients);
        const logsToCreate = failedPhones.map(phone => ({
          school: schoolId,
          recipientPhone: phone || 'unknown',
          message,
          messageType: messageType || 'custom',
          bulkBatchId,
          status,
          apiResponse: error.response?.data || error.message
        }));
        await SmsLog.insertMany(logsToCreate).catch(console.error);
      }

      throw error;
    }
  }

  async sendSystemSms({ schoolId, recipients, message, sender, messageType = 'system' }) {
    try {
      const apiKey = process.env.ARKESEL_API_KEY;
      if (!apiKey) throw new Error('ARKESEL_API_KEY is not configured');

      if (!recipients || recipients.length === 0) {
        throw new Error('No valid recipients provided');
      }

      const { formattedRecipients, invalidRecipients } = normalizeRecipientsWithStats(recipients);

      if (formattedRecipients.length === 0) {
        throw new Error('No valid phone numbers after formatting');
      }

      if (invalidRecipients.length > 0) {
        console.warn('Skipping invalid system SMS phone numbers:', {
          schoolId,
          invalidPhoneCount: invalidRecipients.length
        });
      }

      const recipientsString = formattedRecipients.join(',');
      let senderId = sender || process.env.ARKESEL_SENDER_ID || 'SYSTEM';
      // Alphanumeric Sender ID must be max 11 characters
      senderId = String(senderId).trim().substring(0, 11);

      const params = new URLSearchParams({
        action: 'send-sms',
        api_key: apiKey,
        to: recipientsString,
        from: senderId,
        sms: message
      });
      
      const response = await axios.get(
        `${ARKESEL_API_URL}?${params.toString()}`
      );

      if (!isSuccessfulProviderResponse(response.data)) {
        const providerMessage = response.data?.message || 'SMS provider rejected the request';
        const providerError = new Error(providerMessage);
        providerError.response = { data: response.data };
        providerError.formattedRecipients = formattedRecipients;
        throw providerError;
      }

      // Log success to database if schoolId is provided
      if (schoolId) {
        const logsToCreate = formattedRecipients.map(phone => ({
          school: schoolId,
          recipientPhone: phone,
          message,
          messageType,
          status: 'sent',
          apiResponse: response.data
        }));
        await SmsLog.insertMany(logsToCreate).catch(console.error);
      }

      return {
        success: true,
        data: response.data,
        recipientsCount: formattedRecipients.length,
        invalidPhoneCount: invalidRecipients.length
      };
    } catch (error) {
      console.error('System SMS Send Error:', error.response?.data || error.message);
      
      // Log failure to database if schoolId is provided
      if (schoolId && recipients && message) {
        const failedPhones = error.formattedRecipients || normalizeRecipients(recipients);
        const logsToCreate = failedPhones.map(phone => ({
          school: schoolId,
          recipientPhone: phone || 'unknown',
          message,
          messageType,
          status: 'failed',
          apiResponse: error.response?.data || error.message
        }));
        await SmsLog.insertMany(logsToCreate).catch(console.error);
      }

      throw error;
    }
  }
}

module.exports = new SmsService();
