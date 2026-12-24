// Copy only. Never interpolate access capabilities into owner dashboards.
export const templates = {
  "digital": {
    "invite": {
      "subject": "Your honest feedback on your digital book",
      "text": "Hello,\n\nYour Hero Story Books digital book has been delivered. If you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional. If we don't hear from you, we may send one reminder. After that we won't ask again.\n\nIs something wrong with your book or your order? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    },
    "reminder": {
      "subject": "One reminder: your feedback on your digital book",
      "text": "Hello,\n\nWe recently asked what you think of your Hero Story Books digital book. This is our one reminder. We won't ask again after this.\n\nIf you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional.\n\nIs something wrong with your book or your order? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    }
  },
  "classic": {
    "invite": {
      "subject": "Your honest feedback on your softcover book",
      "text": "Hello,\n\nYour Hero Story Books softcover book has arrived. If you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional. If we don't hear from you, we may send one reminder. After that we won't ask again.\n\nHas the book not arrived, or is something wrong with it? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    },
    "reminder": {
      "subject": "One reminder: your feedback on your softcover book",
      "text": "Hello,\n\nWe recently asked what you think of your Hero Story Books softcover book. This is our one reminder. We won't ask again after this.\n\nIf you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional.\n\nHas the book not arrived, or is something wrong with it? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    }
  },
  "premium": {
    "invite": {
      "subject": "Your honest feedback on your hardcover book",
      "text": "Hello,\n\nYour Hero Story Books hardcover book has arrived. If you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional. If we don't hear from you, we may send one reminder. After that we won't ask again.\n\nHas the book not arrived, or is something wrong with it? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    },
    "reminder": {
      "subject": "One reminder: your feedback on your hardcover book",
      "text": "Hello,\n\nWe recently asked what you think of your Hero Story Books hardcover book. This is our one reminder. We won't ask again after this.\n\nIf you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional.\n\nHas the book not arrived, or is something wrong with it? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    }
  },
  "combined": {
    "invite": {
      "subject": "Your honest feedback on your Hero Story Books order",
      "text": "Hello,\n\nYour Hero Story Books order is complete. If you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional. If we don't hear from you, we may send one reminder. After that we won't ask again.\n\nIs something missing or wrong with your order? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    },
    "reminder": {
      "subject": "One reminder: your feedback on your Hero Story Books order",
      "text": "Hello,\n\nWe recently asked what you think of your Hero Story Books order. This is our one reminder. We won't ask again after this.\n\nIf you like, you can rate it from 1 to 5. Any honest rating is welcome.\n\nYour rating is saved privately. Nothing is shown publicly unless you give separate permission.\n\nGive a rating:\n{{feedback_link}}\n\nResponding is optional.\n\nIs something missing or wrong with your order? Write to {{support_email}} and we will help with that first.\n\nTo stop feedback emails from Hero Story Books:\n{{opt_out_link}}\n\nHero Story Books"
    }
  }
} as const;
